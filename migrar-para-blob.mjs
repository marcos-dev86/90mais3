#!/usr/bin/env node
// ────────────────────────────────────────────────────────────────────────────
// Migração única: envia as fotos desta pasta para o Vercel Blob e troca, no
// banco, os caminhos antigos ("Camisas/TIMÃO A FRENTE.webp") pelas URLs novas.
//
// Usa o arquivo "mapa de arquivos.csv" (caminho antigo ; caminho novo) para saber
// qual foto desta pasta corresponde a cada caminho que está gravado no banco.
//
// Uso (veja LEIA-ME-MIGRACAO.md):
//   node migrar-para-blob.mjs --simular   → só confere arquivos e banco, não envia nada
//   node migrar-para-blob.mjs             → envia as fotos ao Blob + gera blob-urls.json
//                                           e atualizar-banco.sql (banco NÃO é alterado)
//   node migrar-para-blob.mjs --aplicar   → faz o envio E atualiza o banco
//   (--forcar reenvia mesmo as fotos que já constam em blob-urls.json)
//
// Variáveis necessárias (ficam em .env.local nesta pasta, ou no ambiente):
//   BLOB_READ_WRITE_TOKEN  → token do Blob Store (não precisa no --simular)
//   DATABASE_URL           → mesma string de conexão Neon usada pela API
// ────────────────────────────────────────────────────────────────────────────
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { put } from '@vercel/blob';
import { neon } from '@neondatabase/serverless';

const AQUI = path.dirname(fileURLToPath(import.meta.url));
try { process.loadEnvFile(path.join(AQUI, '.env.local')); } catch { /* sem .env.local: usa o ambiente */ }

const args    = new Set(process.argv.slice(2));
const SIMULAR = args.has('--simular');
const APLICAR = args.has('--aplicar');
const FORCAR  = args.has('--forcar');

const ARQ_CSV  = path.join(AQUI, 'mapa de arquivos.csv');
const ARQ_URLS = path.join(AQUI, 'blob-urls.json');
const ARQ_SQL  = path.join(AQUI, 'atualizar-banco.sql');
const CONCORRENCIA = 4;

const norm  = (t) => String(t ?? '').normalize('NFC').trim();
const chave = (t) => norm(t).toLowerCase();               // comparação sem diferença de maiúsculas
const ehUrl = (t) => /^https?:\/\//i.test(String(t ?? ''));

function slug(texto) {
  return String(texto).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

// "Brasileirao/Flamengo rubro-negra Arrascaeta 10/frente.webp"
//   → "camisas/brasileirao/flamengo-rubro-negra-arrascaeta-10/frente.webp"
function pathnameBlob(caminhoNovo) {
  const partes = caminhoNovo.split('/');
  const arquivo = partes.pop();
  const ext = path.extname(arquivo);
  const nome = slug(path.basename(arquivo, ext)) || 'foto';
  return ['camisas', ...partes.map(slug), nome + ext.toLowerCase()].join('/');
}

async function lerMapa() {
  const bruto = (await fs.readFile(ARQ_CSV, 'utf8')).replace(/^\uFEFF/, '');
  const linhas = bruto.split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(1); // sem cabeçalho
  const mapa = [];
  for (const linha of linhas) {
    const [velho, novo] = linha.split(';').map(norm);
    if (!velho || !novo) throw new Error(`Linha inválida no CSV: "${linha}"`);
    mapa.push({ velho, novo });
  }
  const vistos = new Map();
  for (const { velho } of mapa) {
    const k = chave(velho);
    if (vistos.has(k)) throw new Error(`Caminho antigo repetido no CSV (ignorando maiúsculas): "${velho}"`);
    vistos.set(k, true);
  }
  return mapa;
}

async function existe(arquivo) {
  try { await fs.access(arquivo); return true; } catch { return false; }
}

async function emLotes(itens, limite, fn) {
  const fila = [...itens];
  const trabalhadores = Array.from({ length: Math.min(limite, fila.length) }, async () => {
    while (fila.length) await fn(fila.shift());
  });
  await Promise.all(trabalhadores);
}

const aspas = (t) => `'${String(t).replace(/'/g, "''")}'`;

function gerarSql(pares) {
  const valores = pares.map(([velho, novo]) => `  (${aspas(velho)}, ${aspas(novo)})`).join(',\n');
  return `-- Gerado por migrar-para-blob.mjs — troca os caminhos antigos pelas URLs do Vercel Blob.
-- Pode ser colado no SQL Editor do Neon. É seguro rodar mais de uma vez.
BEGIN;

-- Só é necessário se as colunas forem VARCHAR(n) curto (as URLs do Blob são mais longas
-- que "Camisas/NOME.webp"). Se já forem TEXT, estas duas linhas não fazem nada.
ALTER TABLE camisas ALTER COLUMN foto_frente TYPE text;
ALTER TABLE camisas ALTER COLUMN foto_costas TYPE text;

UPDATE camisas c SET foto_frente = m.novo
FROM (VALUES
${valores}
) AS m(velho, novo)
WHERE lower(c.foto_frente) = lower(m.velho);

UPDATE camisas c SET foto_costas = m.novo
FROM (VALUES
${valores}
) AS m(velho, novo)
WHERE lower(c.foto_costas) = lower(m.velho);

COMMIT;
`;
}

// ── 1. Lê o CSV e confere se todas as fotos existem nesta pasta ─────────────
console.log(`\n90+3 — migração das fotos para o Vercel Blob${SIMULAR ? '  [SIMULAÇÃO]' : ''}\n`);

const mapa = await lerMapa();
const faltando = [];
for (const { novo } of mapa) {
  if (!(await existe(path.join(AQUI, novo)))) faltando.push(novo);
}
console.log(`CSV: ${mapa.length} fotos mapeadas.`);
if (faltando.length) {
  console.error(`\n✘ ${faltando.length} arquivo(s) do CSV não foram encontrados nesta pasta:`);
  faltando.forEach(f => console.error(`   - ${f}`));
  process.exit(1);
}
console.log('✔ Todos os arquivos do CSV existem na pasta.');

// ── 2. Envia para o Blob ────────────────────────────────────────────────────
const urlsPorNovo = {}; // caminho novo → URL no Blob
if (!SIMULAR) {
  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    console.error('\n✘ Falta BLOB_READ_WRITE_TOKEN (veja o passo 2 do LEIA-ME-MIGRACAO.md).');
    process.exit(1);
  }

  let jaEnviadas = {};
  if (!FORCAR) {
    try { jaEnviadas = JSON.parse(await fs.readFile(ARQ_URLS, 'utf8')); } catch { /* primeira execução */ }
  }

  const unicos = [...new Set(mapa.map(m => m.novo))];
  const falhas = [];
  let feitas = 0;
  console.log(`\nEnviando ${unicos.length} foto(s) ao Blob (${CONCORRENCIA} por vez)…`);

  await emLotes(unicos, CONCORRENCIA, async (novo) => {
    const velhoDoNovo = mapa.find(m => m.novo === novo).velho;
    if (jaEnviadas[velhoDoNovo]) {
      urlsPorNovo[novo] = jaEnviadas[velhoDoNovo];
      feitas++;
      return;
    }
    try {
      const conteudo = await fs.readFile(path.join(AQUI, novo));
      // Nome fixo (sem sufixo aleatório) + allowOverwrite → rodar de novo não duplica nada.
      const blob = await put(pathnameBlob(novo), conteudo, {
        access: 'public',
        addRandomSuffix: false,
        allowOverwrite: true,
        contentType: 'image/webp',
      });
      urlsPorNovo[novo] = blob.url;
      feitas++;
      console.log(`  [${String(feitas).padStart(2)}/${unicos.length}] ${novo}`);
    } catch (e) {
      falhas.push({ novo, motivo: e.message });
      console.error(`  ✘ ${novo}: ${e.message}`);
    }
  });

  if (falhas.length) {
    // Guarda o que já foi enviado, para a próxima execução pular essas fotos.
    const parciais = { ...jaEnviadas };
    for (const { velho, novo } of mapa) if (urlsPorNovo[novo]) parciais[velho] = urlsPorNovo[novo];
    await fs.writeFile(ARQ_URLS, JSON.stringify(parciais, null, 2) + '\n');
    console.error(`\n✘ ${falhas.length} envio(s) falharam. Nada foi alterado no banco. Rode o comando de novo — as fotos que já foram enviadas serão puladas.`);
    process.exit(1);
  }

  const urlsPorVelho = Object.fromEntries(mapa.map(({ velho, novo }) => [velho, urlsPorNovo[novo]]));
  await fs.writeFile(ARQ_URLS, JSON.stringify(urlsPorVelho, null, 2) + '\n');
  await fs.writeFile(ARQ_SQL, gerarSql(Object.entries(urlsPorVelho)));
  console.log(`\n✔ ${unicos.length} foto(s) no Blob.`);
  console.log(`  Gravados: ${path.basename(ARQ_URLS)} e ${path.basename(ARQ_SQL)}`);
}

// ── 3. Banco de dados ───────────────────────────────────────────────────────
if (!process.env.DATABASE_URL) {
  if (APLICAR) { console.error('\n✘ --aplicar precisa de DATABASE_URL.'); process.exit(1); }
  console.log('\n(DATABASE_URL não definida: pulei a conferência do banco.)');
  process.exit(0);
}

const sql = neon(process.env.DATABASE_URL);
const camisas = await sql`SELECT id, nome, ativo, foto_frente, foto_costas FROM camisas ORDER BY id`;
const porChave = new Map(mapa.map(m => [chave(m.velho), m.velho]));

let aMigrar = 0, jaMigradas = 0;
const semCorrespondencia = [];
for (const c of camisas) {
  for (const col of ['foto_frente', 'foto_costas']) {
    const valor = c[col];
    if (ehUrl(valor))                    jaMigradas++;
    else if (porChave.has(chave(valor))) aMigrar++;
    else                                 semCorrespondencia.push({ id: c.id, nome: c.nome, ativo: c.ativo, coluna: col, valor });
  }
}

console.log(`\nBanco: ${camisas.length} camisa(s) (${camisas.length * 2} fotos).`);
console.log(`  ${aMigrar} foto(s) com caminho antigo encontrado no CSV → serão trocadas`);
console.log(`  ${jaMigradas} foto(s) já são URL (nada a fazer)`);
if (semCorrespondencia.length) {
  console.log(`  ${semCorrespondencia.length} foto(s) SEM correspondência no CSV (ficam como estão):`);
  semCorrespondencia.forEach(s =>
    console.log(`     - camisa #${s.id} "${s.nome}"${s.ativo === false ? ' (inativa)' : ''} · ${s.coluna} = ${JSON.stringify(s.valor)}`));
}

const [{ frente_max, costas_max }] = await sql`
  SELECT
    MAX(character_maximum_length) FILTER (WHERE column_name = 'foto_frente') AS frente_max,
    MAX(character_maximum_length) FILTER (WHERE column_name = 'foto_costas') AS costas_max
  FROM information_schema.columns WHERE table_name = 'camisas' AND column_name IN ('foto_frente', 'foto_costas')`;
const precisaAlargar = (frente_max && frente_max < 500) || (costas_max && costas_max < 500);
if (precisaAlargar) {
  console.log(`  ⚠ As colunas de foto são VARCHAR(${frente_max ?? costas_max}) — curtas demais para URLs do Blob.`
    + (APLICAR ? ' Serão alargadas para TEXT.' : ' O --aplicar (ou o .sql) alarga para TEXT.'));
}

if (!APLICAR) {
  console.log(`\nO banco NÃO foi alterado. Para aplicar: node migrar-para-blob.mjs --aplicar${SIMULAR ? '' : '  (ou rode o atualizar-banco.sql no Neon)'}`);
  process.exit(0);
}
if (SIMULAR) { console.error('\n✘ --simular e --aplicar não podem ser usados juntos.'); process.exit(1); }

// ── 4. Aplica (tudo numa transação: ou atualiza tudo, ou nada) ──────────────
const linhasJson = JSON.stringify(Object.entries(JSON.parse(await fs.readFile(ARQ_URLS, 'utf8')))
  .map(([velho, novo]) => ({ velho, novo })));

const comandos = [];
if (precisaAlargar) {
  comandos.push(sql`ALTER TABLE camisas ALTER COLUMN foto_frente TYPE text`);
  comandos.push(sql`ALTER TABLE camisas ALTER COLUMN foto_costas TYPE text`);
}
comandos.push(sql`
  UPDATE camisas c SET foto_frente = m.novo
  FROM jsonb_to_recordset(${linhasJson}::jsonb) AS m(velho text, novo text)
  WHERE lower(c.foto_frente) = lower(m.velho)
  RETURNING c.id`);
comandos.push(sql`
  UPDATE camisas c SET foto_costas = m.novo
  FROM jsonb_to_recordset(${linhasJson}::jsonb) AS m(velho text, novo text)
  WHERE lower(c.foto_costas) = lower(m.velho)
  RETURNING c.id`);

const resultados = await sql.transaction(comandos);
const [atualizadasFrente, atualizadasCostas] = resultados.slice(-2).map(r => r.length);
console.log(`\n✔ Banco atualizado: ${atualizadasFrente} foto(s) de frente e ${atualizadasCostas} de costas trocadas.`);

const restantes = (await sql`SELECT id, nome FROM camisas WHERE foto_frente !~ '^https?://' OR foto_costas !~ '^https?://' ORDER BY id`);
if (restantes.length) {
  console.log(`  ${restantes.length} camisa(s) ainda com foto em caminho antigo (sem correspondência no CSV):`);
  restantes.forEach(r => console.log(`     - #${r.id} ${r.nome}`));
} else {
  console.log('  Todas as camisas agora usam URLs do Blob. 🎉');
}
