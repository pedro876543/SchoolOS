/* SchoolOS: servidor do site (função da Vercel).
   Guarda contas e conteúdo em um banco Redis (Upstash) e decide quem pode mudar o quê.
   Nenhuma regra importante depende da tela: tudo é conferido aqui de novo. */
const crypto = require('crypto');

const DONO = 'dono';                   // identificador fixo do administrador principal
const NOME_DONO = 'Pedro Henrique';    // administrador principal; CODIGO_ADMIN é opcional e serve para recuperar a senha
const DIAS = 60;               // tempo que a pessoa fica conectada no aparelho
const URL_BANCO = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const CHAVE_BANCO = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

const PESSOAIS = ['tarefa', 'nota', 'lembrete', 'meta', 'favorito', 'perfil', 'estudo'];
const DA_ESCOLA = ['disciplina', 'turma', 'categoria', 'horario'];
const CAMPOS = { // o que aluno e representante podem preencher
  aviso: ['titulo', 'corpo', 'categoria', 'validade', 'fonte', 'foto', 'fotoTexto'],
  enquete: ['titulo', 'opcoes', 'validade', 'fonte'],
  evento: ['titulo', 'categoria', 'data', 'fim', 'hora', 'aula', 'disciplina', 'descricao', 'fonte', 'estudar'],
  material: ['titulo', 'formato', 'url', 'conteudo', 'disciplina', 'professor', 'assunto', 'descricao', 'fonte']
};
const MOTIVOS = ['Informação errada', 'Desatualizado', 'Link não funciona', 'Conteúdo inadequado', 'Expõe dados de alguém'];

const MAX = { corpo: 6000, conteudo: 6000, estudar: 2000, opcoes: 800 }; // limite de letras; o resto fica em 600
const opcoesDe = r => String(r?.opcoes || '').split('\n').map(x => x.trim()).filter(Boolean);

class Falha extends Error { constructor(status, erro, cod) { super(erro); this.status = status; this.cod = cod; } }

/* ---------- banco ---------- */
async function banco(...cmds) {
  const r = await fetch(URL_BANCO.replace(/\/$/, '') + '/pipeline', { method: 'POST', headers: { Authorization: 'Bearer ' + CHAVE_BANCO, 'Content-Type': 'application/json' }, body: JSON.stringify(cmds.map(c => c.map(String))) });
  const j = await r.json();
  if (!r.ok || !Array.isArray(j)) throw new Error('banco: ' + (j.error || r.status));
  const ruim = j.find(x => x.error);
  if (ruim) throw new Error('banco: ' + ruim.error);
  return j.map(x => x.result);
}
const ler = s => { try { return JSON.parse(s); } catch { return null; } };
const mapa = l => { const o = {}; for (let i = 0; i < (l || []).length; i += 2) o[l[i]] = ler(l[i + 1]); return o; };

/* ---------- nomes, senhas e sessões ---------- */
const limpa = s => String(s || '').normalize('NFC').trim().replace(/\s+/g, ' ');
const chaveDe = s => limpa(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const novoId = () => 'u' + crypto.randomBytes(8).toString('hex');
const embaralha = (senha, sal) => new Promise((ok, no) => crypto.scrypt(senha.normalize('NFC'), sal, 32, { N: 16384, r: 8, p: 1 }, (e, k) => e ? no(e) : ok(k.toString('hex'))));
const iguais = (a, b) => crypto.timingSafeEqual(Buffer.from(sha(a)), Buffer.from(sha(b)));
async function novaSenha(u, senha) { u.sal = crypto.randomBytes(16).toString('hex'); u.senha = await embaralha(senha, u.sal); u.ver = (u.ver || 0) + 1; }
const confere = async (u, senha) => iguais(await embaralha(String(senha || '').slice(0, 200), u?.sal || 'x'), u?.senha || 'y') && !!u;

const papelDe = u => u.pid === DONO ? 'dono' : u.admin ? 'admin' : u.cargo ? 'representante' : 'aluno';
const ehAdmin = u => ['dono', 'admin'].includes(papelDe(u));
const gravaUsuario = u => ['HSET', 'so:usuarios', u.id, JSON.stringify(u)];

function biscoito(res, v, seg) { res.setHeader('Set-Cookie', `so=${v}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${seg}`); }
async function abreSessao(res, u, req) {
  const velha = req && senhaDaSessao(req); if (velha) await banco(['DEL', 'so:s:' + sha(velha)]);
  const t = crypto.randomBytes(32).toString('hex');
  await banco(['SET', 'so:s:' + sha(t), u.id + ':' + u.ver, 'EX', DIAS * 86400]);
  biscoito(res, t, DIAS * 86400);
}
const senhaDaSessao = req => (/(?:^|;\s*)so=([0-9a-f]{64})/.exec(req.headers.cookie || '') || [])[1];
async function quem(req) {
  const t = senhaDaSessao(req);
  if (!t) return null;
  const [s] = await banco(['GET', 'so:s:' + sha(t)]);
  if (!s) return null;
  const [id, ver] = s.split(':'), [j] = await banco(['HGET', 'so:usuarios', id]), u = ler(j);
  return u && String(u.ver) === ver ? u : null;
}
/* ---------- lista da turma e nomes parecidos ----------
   A lista fica no banco, nunca no código, porque o repositório é público. */
const LIGA = ['de', 'da', 'do', 'das', 'dos', 'e'];
/* como o nome soa: Tiago e Thiago, Raquel e Rakel ficam iguais */
const som = p => chaveDe(p).replace(/ç/g, 's').replace(/[^a-z]/g, '').replace(/ph/g, 'f').replace(/[sc]h/g, 'x').replace(/([^ln]|^)h/g, '$1').replace(/th/g, 't').replace(/ck/g, 'k').replace(/qu?/g, 'k').replace(/c(?=[eiy])/g, 's').replace(/c/g, 'k').replace(/g(?=[eiy])/g, 'j').replace(/w/g, 'v').replace(/y/g, 'i').replace(/z/g, 's').replace(/n$/, 'm').replace(/(.)\1+/g, '$1');
const partes = n => limpa(n).split(/[\s.-]+/).filter(p => p && !LIGA.includes(chaveDe(p))).map(som).filter(Boolean);
function distancia(a, b) {
  let l = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) { const n = [i]; for (let j = 1; j <= b.length; j++) n[j] = Math.min(n[j - 1] + 1, l[j] + 1, l[j - 1] + (a[i - 1] !== b[j - 1])); l = n; }
  return l[b.length];
}
function parecido(a, b) { // 0 = nada a ver, 1 = igual
  if (a === b) return 1;
  if ((a.length >= 3 || a.length === 1) && b.startsWith(a)) return .9;
  const t = Math.max(a.length, b.length), x = distancia(a, b);
  return x <= (t >= 7 ? 2 : t >= 4 ? 1 : 0) ? 1 - x / t : 0;
}
function pontua(digitado, nome) {
  const D = partes(digitado), N = partes(nome), livres = [...N]; let soma = 0, n = 0, menor = 1, maior = 0;
  for (const p of D) { let m = 0, k = -1; livres.forEach((q, i) => { const x = parecido(p, q); if (x > m) { m = x; k = i; } }); if (k >= 0) { livres.splice(k, 1); soma += m; n++; } menor = Math.min(menor, m); maior = Math.max(maior, m); }
  return { nota: D.length && n ? soma / D.length + (livres.length ? 0 : maior >= .9 ? .4 : .2) + (maior >= .95 ? .15 : 0) + n * .05 : 0, dentro: D.length > 0 && menor >= .95 };
}
const nomesDe = p => [p.nome, ...(p.ap || [])];
async function turma() { const [j] = await banco(['GET', 'so:turma']), L = ler(j) || []; return L.some(p => p.id === DONO) ? L : [{ id: DONO, nome: NOME_DONO }, ...L]; }
/* nome curto: o menor começo, com pelo menos duas palavras, que não se confunde com outro */
function curto(p, L) {
  const W = p.nome.split(' ');
  for (let i = 2; i < W.length; i++) { const x = W.slice(0, i).join(' '); if (!LIGA.includes(chaveDe(W[i - 1])) && !L.some(o => o.id !== p.id && chaveDe(o.nome + ' ').startsWith(chaveDe(x)))) return x; }
  return p.nome;
}
function procura(digitado, L, todos) {
  const A = L.map(p => ({ p, ...nomesDe(p).map(n => pontua(digitado, n)).sort((a, b) => b.nota - a.nota)[0] })).filter(x => x.nota >= .5).sort((a, b) => b.nota - a.nota);
  const melhor = A[0]?.nota || 0, certo = A.some(x => x.dentro), F = todos ? A : A.filter(x => certo ? x.dentro : x.nota >= melhor - .25);
  const igual = F.length === 1 && nomesDe(F[0].p).concat(curto(F[0].p, L)).some(n => chaveDe(n) === chaveDe(digitado));
  return { achados: F.slice(0, 8).map(x => x.p), igual };
}
/* freia quem tenta adivinhar senhas */
async function freio(nome, max, seg) {
  const k = 'so:f:' + sha(nome).slice(0, 24), [, n] = await banco(['SET', k, 0, 'EX', seg, 'NX'], ['INCR', k]);
  if (n > max) throw new Falha(429, 'Muitas tentativas. Espere alguns minutos e tente de novo.');
}
const ipDe = req => String(req.headers['x-real-ip'] || req.headers['x-forwarded-for'] || '?').split(',')[0].trim();
function validaSenha(s) {
  if (typeof s !== 'string' || s.length < 6) throw new Falha(400, 'A senha precisa ter pelo menos 6 caracteres.');
  if (s.length > 100) throw new Falha(400, 'A senha é longa demais.');
}

/* ---------- registro de acessos: quem, quando e em que tipo de aparelho (sem endereço de internet) ---------- */
const aparelho = req => { const a = String(req.headers['user-agent'] || ''); return /iPhone|iPod/.test(a) ? 'iPhone' : /iPad|Tablet/.test(a) ? 'Tablet' : /Android/.test(a) ? 'Celular Android' : /Windows|Macintosh|Linux|CrOS/.test(a) ? 'Computador' : 'Outro aparelho'; };
const anota = (req, u, fez) => [['LPUSH', 'so:log', JSON.stringify({ id: u.id, nome: u.nome, fez, em: agora(), ap: aparelho(req) })], ['LTRIM', 'so:log', 0, 299]];
/* administrador testando como outra função: o servidor aplica as regras dela de verdade */
const finge = (u, como) => ehAdmin(u) && ['representante', 'aluno'].includes(como) ? { ...u, pid: 'teste', admin: false, cargo: como === 'representante' ? u.cargo || 'lider' : undefined } : u;

/* ---------- conteúdo ---------- */
const dataOk = s => /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(s || '');
const agora = s => /^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(s || '') ? s : new Date(Date.now() - 108e5).toISOString().slice(0, 16);

const FOTO = /^f[0-9a-f]{24}$/;
function conferido(r) { // evita que um registro torto quebre a tela dos outros
  const vazioOuData = k => r[k] == null || r[k] === '' || dataOk(r[k]);
  if (['evento', 'lembrete'].includes(r.tipo) && !dataOk(r.data)) throw new Falha(400, 'Data inválida.');
  if (!['data', 'fim', 'validade', 'prazo'].every(vazioOuData)) throw new Falha(400, 'Data inválida.');
  if ((CAMPOS[r.tipo] || ['tarefa', 'nota', 'lembrete', 'meta'].includes(r.tipo)) && !limpa(r.titulo)) throw new Falha(400, 'Falta o título.');
  if (['disciplina', 'turma', 'categoria'].includes(r.tipo) && !limpa(r.nome)) throw new Falha(400, 'Falta o nome.');
  if (r.tipo === 'horario' && !Array.isArray(r.aulas)) throw new Falha(400, 'Horário inválido.');
  if (r.tipo === 'material' && r.formato === 'link' && !/^https:\/\//.test(r.url || '')) throw new Falha(400, 'O link precisa começar com https://');
  if (CAMPOS[r.tipo] && !['oficial', 'aluno', 'revisao', 'recusado'].includes(r.status)) throw new Falha(400, 'Situação inválida.');
  if (r.tipo === 'enquete') { const L = opcoesDe(r); if (L.length < 2 || L.length > 8 || L.some(o => o.length > 90) || new Set(L.map(chaveDe)).size < L.length) throw new Falha(400, 'A enquete precisa de 2 a 8 opções diferentes, uma por linha.'); r.opcoes = L.join('\n'); }
  if (r.foto && !FOTO.test(r.foto)) throw new Falha(400, 'Foto inválida.');
  if (r.tipo === 'aviso') r.fixado = r.fixado ? '1' : '';
  r.criadoEm = agora(r.criadoEm); r.atualizadoEm = agora(r.atualizadoEm); r.ts = Date.now();
  return r;
}

async function salvar(u, r) {
  if (!r || typeof r !== 'object' || !/^[\w-]{1,90}$/.test(r.id || '') || JSON.stringify(r).length > 40000) throw new Falha(400, 'Não foi possível salvar este item.');
  if (PESSOAIS.includes(r.tipo)) {
    const k = 'so:p:' + u.id;
    if (r.apagado) { await banco(['HDEL', k, r.id], ['INCR', 'so:pv:' + u.id]); return r; }
    conferido(r);
    const [n] = await banco(['HLEN', k]);
    if (n > 1500) throw new Falha(400, 'Sua área pessoal está cheia. Apague itens antigos.');
    await banco(['HSET', k, r.id, JSON.stringify({ ...r, dono: u.id })], ['INCR', 'so:pv:' + u.id]);
    return { ...r, dono: u.id };
  }
  if (!CAMPOS[r.tipo] && !DA_ESCOLA.includes(r.tipo) && r.tipo !== 'sinal') throw new Falha(400, 'Tipo desconhecido.');
  const [aj] = await banco(['HGET', 'so:escola', r.id]), antes = ler(aj), adm = ehAdmin(u), rep = papelDe(u) === 'representante';
  if (antes && antes.tipo !== r.tipo) throw new Falha(400, 'Tipo diferente do original.');
  let novo;
  if (!adm) {
    /* só mexe no que é seu, e nunca nas datas e cadastros que já vêm no app */
    if (!/^n[0-9a-z]{8,40}$/.test(r.id) || (antes && antes.autor !== u.id) || antes?.status === 'oficial') throw new Falha(403, 'Só a administração pode mudar este item.');
    if (r.tipo === 'sinal') {
      if (antes || !MOTIVOS.includes(r.motivo) || !/^[\w-]{1,90}$/.test(r.ref || '')) throw new Falha(403, 'Não foi possível sinalizar.');
      novo = { id: r.id, tipo: 'sinal', ref: r.ref, motivo: r.motivo, texto: String(r.texto || '').slice(0, 500), autor: u.id, estado: 'aberto' };
    } else if (CAMPOS[r.tipo]) {
      if (r.apagado) novo = null;
      else {
        await freio('pub:' + u.id, 40, 3600);
        novo = { id: r.id, tipo: r.tipo, turma: null, autor: u.id, status: rep ? 'aluno' : 'revisao', motivo: '' };
        for (const c of CAMPOS[r.tipo]) novo[c] = String(r[c] ?? '').slice(0, MAX[c] || 600);
        novo.historico = [...(antes?.historico || []), { em: agora(r.atualizadoEm), por: u.id, oque: String((r.historico || []).at(-1)?.oque || 'Salvou').slice(0, 120) }].slice(-30);
      }
    } else throw new Falha(403, 'Só a administração pode mudar isto.');
  } else {
    novo = r.apagado ? null : { ...r, autor: antes?.autor || r.autor || u.id };
    if (novo && CAMPOS[r.tipo]) {
      novo.historico = (Array.isArray(r.historico) ? r.historico : []).slice(-30);
      if (novo.historico.length) novo.historico[novo.historico.length - 1] = { ...novo.historico.at(-1), por: u.id };
    }
  }
  if (!novo) novo = { id: r.id, tipo: r.tipo, apagado: true, autor: antes?.autor, ts: Date.now() };
  else novo = conferido({ ...novo, criadoEm: antes?.criadoEm || r.criadoEm, atualizadoEm: r.atualizadoEm });
  const extra = [];
  /* foto: só entra a que a própria pessoa enviou; a trocada some depois de um dia */
  if (novo.foto && novo.foto !== antes?.foto) {
    const [f] = await banco(['GET', 'so:foto:' + novo.foto]);
    if (ler(f)?.por !== u.id && !adm) throw new Falha(400, 'A foto não chegou. Escolha de novo.');
    if (!f) throw new Falha(400, 'A foto não chegou. Escolha de novo.');
  }
  if (novo.foto) extra.push(['PERSIST', 'so:foto:' + novo.foto]);
  if (antes?.foto && antes.foto !== novo.foto) extra.push(['EXPIRE', 'so:foto:' + antes.foto, 86400]);
  if (antes?.tipo === 'enquete' && !antes.apagado && !novo.apagado && antes.opcoes !== novo.opcoes && (await votos())[novo.id]?.length) throw new Falha(400, 'Já tem voto nesta enquete. Para mudar as opções, crie outra.');
  /* só uma notícia fixada por vez */
  if (novo.fixado && !antes?.fixado) for (const o of Object.values(mapa((await banco(['HGETALL', 'so:escola']))[0]))) if (o?.fixado && o.id !== novo.id) extra.push(['HSET', 'so:escola', o.id, JSON.stringify({ ...o, fixado: '', ts: Date.now() })]);
  await banco(['HSET', 'so:escola', novo.id, JSON.stringify(novo)], ...extra, ['INCR', 'so:v']);
  return novo;
}

/* votos: { enquete: [[pessoa, opção], ...] }. A tela só recebe os totais e o voto de quem pergunta */
async function votos() { const [l] = await banco(['HGETALL', 'so:votos']), V = {}; for (let i = 0; i < (l || []).length; i += 2) { const [e, p] = l[i].split(':'); (V[e] ??= []).push([p, +l[i + 1]]); } return V; }
const visivel = r => r && !r.apagado && ['oficial', 'aluno'].includes(r.status);

/* ---------- chamada da turma ----------
   so:pres:<pessoa> guarda, por dia, o que o líder marcou ("2027-03-10") e o que a pessoa respondeu ("2027-03-10#c").
   O aluno nunca muda a própria marcação: ele confirma ou reporta, e o líder, o vice ou a administração decide.
   A resposta tem r: 'ok' (confirmou), 'analise', 'aceito' ou 'nao'. so:rep é a fila dos reportes em análise. */
const cuida = u => papelDe(u) !== 'aluno'; // líder, vice e administradores
const diaMenos = n => new Date(Date.now() - 108e5 - n * 864e5).toISOString().slice(0, 10);
const presencas = l => { const M = mapa(l); return Object.keys(M).filter(k => dataOk(k) && M[k]).sort().map(d => ({ d, ...M[d], c: M[d + '#c'] || null })); };
const marca = x => { if (!['p', 'a', 'f'].includes(x?.s)) throw new Falha(400, 'Escolha presente, atraso ou falta.'); if (x.s === 'a' && !(Number.isInteger(x.n) && x.n >= 1 && x.n <= 12)) throw new Falha(400, 'Escolha em que aula a pessoa chegou.'); return { s: x.s, n: x.s === 'a' ? x.n : 0 }; };
const mesma = (a, b) => !!a && !!b && a.s === b.s && (a.n || 0) === (b.n || 0);
const comoEsta = m => m.s === 'p' ? 'presente' : m.s === 'f' ? 'com falta' : `com atraso, chegou na ${m.n}ª aula`;
const limpaDia = async d => (await turma()).flatMap(p => [['HDEL', 'so:pres:' + p.id, d, d + '#c'], ['HDEL', 'so:rep', p.id + ':' + d]]);
function diaDaChamada(u, d) {
  if (!cuida(u)) throw new Falha(403, 'Só o líder, o vice-líder e a administração fazem a chamada.');
  if (!dataOk(d) || d > diaMenos(0)) throw new Falha(400, 'Escolha o dia de hoje ou um dia que já passou.');
  if (!ehAdmin(u) && d < diaMenos(7)) throw new Falha(403, 'A chamada pode ser corrigida por até 7 dias. Depois, fale com a administração.');
}

async function fila(l, U, u) { // reportes esperando análise, do mais antigo para o mais novo
  const F = Object.values(mapa(l)).filter(Boolean); if (!F.length) return [];
  const T = await turma();
  return F.filter(x => T.some(p => p.id === x.p)).sort((a, b) => a.em - b.em).map(x => ({ ...x, nome: U.find(y => y.pid === x.p)?.nome || curto(T.find(p => p.id === x.p), T), seu: !ehAdmin(u) && x.p === u.pid }));
}

async function dados(real, v, como) {
  const u = finge(real, como);
  const publica = papelDe(u) !== 'aluno', [g, p, w] = await banco(['GET', 'so:v'], ['GET', 'so:pv:' + u.id], ['GET', 'so:vv']), atual = `${g || 0}.${p || 0}${publica ? '.' + (w || 0) : ''}`;
  if (v === atual) return { v, igual: true };
  const L = papelDe(u) === 'dono' ? await turma() : null, lg = L ? (await banco(['LRANGE', 'so:log', 0, 299]))[0] : [];
  const [e, m, us, vi, pr, ch, rp] = await banco(['HGETALL', 'so:escola'], ['HGETALL', 'so:p:' + u.id], ['HGETALL', 'so:usuarios'], ['HGETALL', 'so:vistos'], ['HGETALL', 'so:pres:' + real.pid], ['HGETALL', 'so:dias'], ['HGETALL', 'so:rep']), V = await votos(), VI = mapa(vi);
  const adm = ehAdmin(u), U = Object.values(mapa(us)).filter(Boolean), escola = [];
  for (const r of Object.values(mapa(e))) {
    if (!r) continue;
    if (adm || r.apagado || r.autor === u.id) escola.push(r);
    else if (r.tipo === 'sinal') { if (r.estado === 'aberto') escola.push({ id: r.id, tipo: 'sinal', ref: r.ref, motivo: r.motivo, texto: '', autor: '', estado: 'aberto', criadoEm: r.criadoEm }); }
    else if (!CAMPOS[r.tipo] || r.status === 'oficial' || r.status === 'aluno') escola.push(r);
  }
  const pessoas = {};
  for (const x of U) if (adm || papelDe(x) !== 'aluno' || x.id === u.id) pessoas[x.id] = x.nome;
  const cargo = c => { const x = U.find(x => x.cargo === c); return x ? { id: x.id, nome: x.nome } : null; };
  const enquetes = {}, viram = {};
  for (const r of escola) if (r.tipo === 'enquete' && !r.apagado) {
    const L = V[r.id] || [], meu = L.find(([q]) => q === u.id)?.[1] ?? null, fim = r.validade && r.validade < agora().slice(0, 10);
    enquetes[r.id] = { total: L.length, meu, n: meu !== null || fim || adm || r.autor === u.id ? opcoesDe(r).map((_, i) => L.filter(([, o]) => o === i).length) : null };
  }
  if (publica) for (const r of escola) if (['aviso', 'enquete'].includes(r.tipo) && visivel(r) && (adm || r.autor === u.id)) viram[r.id] = U.filter(x => x.id !== r.autor && (VI[x.id] || []).includes(r.id)).length;
  return {
    reportes: publica ? await fila(rp, U, u) : undefined,
    presenca: presencas(pr), chamadaHoje: !!mapa(ch)[diaMenos(0)],
    dias: Object.fromEntries(Object.entries(mapa(ch)).filter(([, x]) => x?.t === 'sem' || x?.t === 'parte').map(([k, x]) => [k, { t: x.t, q: x.q || 0, motivo: x.motivo || '' }])),
    enquetes, viram, pessoasTotal: U.length, vistos: VI[u.id] || [],
    v: atual, escola, pessoal: Object.values(mapa(m)).filter(Boolean), pessoas,
    eu: { id: u.id, nome: u.nome, papel: papelDe(u), cargo: u.cargo || '', trocar: !!u.trocar, testa: ehAdmin(real) },
    equipe: { lider: cargo('lider'), vice: cargo('vice') },
    contas: papelDe(u) === 'dono' ? U.map(x => ({ id: x.id, nome: x.nome, papel: papelDe(x), admin: !!x.admin, cargo: x.cargo || '', em: x.em, pid: x.pid, ult: x.ult || '', vezes: x.vezes || 0 })).sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR')) : undefined,
    log: L ? lg.map(ler).filter(Boolean) : undefined,
    lista: L ? L.map(p => ({ id: p.id, nome: nomesDe(p).join(' ou ') })) : undefined
  };
}

/* ---------- pedidos ---------- */
async function visita(req, u, fez) { u.ult = agora(); u.vezes = (u.vezes || 0) + 1; await banco(gravaUsuario(u), ...anota(req, u, fez)); }
const SemConta = {
  /* quem pode ser a pessoa que digitou este nome */
  async reconhecer(req, res, x) {
    const nome = limpa(x.nome).slice(0, 80);
    await freio('nomes:' + ipDe(req), 200, 900);
    if (partes(nome).length < 1) throw new Falha(400, 'Escreva seu nome usando letras.', 'NOME');
    const L = await turma(), { achados, igual } = procura(nome, L, !!x.todos);
    if (!achados.length) throw new Falha(404, L.length < 2 ? 'A lista da turma ainda não foi colocada. Fale com o administrador.' : 'Não achei esse nome na lista da turma. Escreva como está na chamada ou fale com o administrador.', 'NOME');
    const contas = await banco(...achados.map(p => ['HGET', 'so:nomes', p.id])), com = contas.filter(Boolean);
    const us = com.length ? await banco(...com.map(id => ['HGET', 'so:usuarios', id])) : [], nomeConta = {};
    us.map(ler).forEach(u => { if (u) nomeConta[u.id] = u.nome; });
    return { igual, achados: achados.map((p, i) => ({ id: p.id, nomes: contas[i] ? [nomeConta[contas[i]] || curto(p, L)] : [curto(p, L), ...(p.ap || [])], conta: !!contas[i] })) };
  },
  async criar(req, res, x) {
    const L = await turma(), p = L.find(o => o.id === x.pessoa);
    if (!p) throw new Falha(404, 'Esse nome não está mais na lista da turma.', 'NOME');
    validaSenha(x.senha);
    const [ja] = await banco(['HGET', 'so:nomes', p.id]);
    let u = ja ? ler((await banco(['HGET', 'so:usuarios', ja]))[0]) : null;
    if (p.id === DONO && !process.env.CODIGO_ADMIN) { // sem código configurado, a primeira conta com este nome é a do administrador, uma única vez
      if (ja) throw new Falha(409, 'A conta do administrador já foi criada. Toque em Entrar e use a senha dela.', 'EXISTE');
      await freio('criar:' + ipDe(req), 80, 3600);
    } else if (p.id === DONO) { // com código configurado, ele cria a conta ou troca uma senha esquecida
      if (!x.codigo) throw new Falha(403, 'Este nome é do administrador. Digite o código de administrador.', 'CODIGO');
      await freio('codigo', 8, 900);
      if (!iguais(String(x.codigo).trim(), process.env.CODIGO_ADMIN.trim())) throw new Falha(403, 'Código de administrador incorreto.', 'CODIGO');
    } else {
      if (u) throw new Falha(409, `${curto(p, L)} já tem conta. Use a senha que você criou.`, 'EXISTE');
      await freio('criar:' + ipDe(req), 80, 3600);
    }
    if (!u) {
      const quer = chaveDe(x.mostrar || x.nome), ap = (p.ap || []).find(n => chaveDe(n) === quer);
      u = { id: ja || novoId(), pid: p.id, nome: ap || curto(p, L), apelido: ap, em: agora().slice(0, 10) };
      if (!ja) { const [n] = await banco(['HSETNX', 'so:nomes', p.id, u.id]); if (!n) throw new Falha(409, 'Esse nome já tem conta.', 'EXISTE'); }
    }
    await novaSenha(u, x.senha); delete u.trocar;
    u.ult = agora(); u.vezes = 1;
    await banco(gravaUsuario(u), ['INCR', 'so:v'], ...anota(req, u, 'Criou a conta'));
    await abreSessao(res, u, req);
    return { ok: true };
  },
  async entrar(req, res, x) {
    const pid = String(x.pessoa || '').slice(0, 40);
    await freio('entrar:' + ipDe(req), 200, 900); await freio('nome:' + pid, 12, 900);
    const [id] = await banco(['HGET', 'so:nomes', pid]);
    const u = id ? ler((await banco(['HGET', 'so:usuarios', id]))[0]) : null;
    if (!await confere(u, x.senha)) { if (u) await banco(...anota(req, u, 'Errou a senha')); throw new Falha(401, 'A senha não confere.', 'SENHA'); }
    await abreSessao(res, u, req); await visita(req, u, 'Entrou');
    await banco(['DEL', 'so:f:' + sha('nome:' + pid).slice(0, 24)]);
    return { ok: true };
  },
  async sair(req, res) {
    const t = senhaDaSessao(req);
    if (t) await banco(['DEL', 'so:s:' + sha(t)]);
    biscoito(res, '', 0);
    return { ok: true };
  }
};
/* ---------- notificações no celular ----------
   Padrão Web Push, sem biblioteca: a mensagem vai cifrada para cada aparelho (RFC 8291) e assinada com a chave do site (RFC 8292).
   O servidor cria a própria chave na primeira vez e guarda no banco. */
const b64 = b => Buffer.from(b).toString('base64url');
const CARTEIROS = /^(fcm\.googleapis\.com|web\.push\.apple\.com|[\w-]+\.push\.apple\.com|updates\.push\.services\.mozilla\.com|[\w.-]+\.notify\.windows\.com)$/;
async function chaveSite() {
  let [j] = await banco(['GET', 'so:vapid']);
  if (!j) { const { privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }); [, j] = await banco(['SET', 'so:vapid', JSON.stringify(privateKey.export({ format: 'jwk' })), 'NX'], ['GET', 'so:vapid']); }
  const k = ler(j); return { jwk: k, pub: b64(Buffer.concat([Buffer.from([4]), Buffer.from(k.x, 'base64url'), Buffer.from(k.y, 'base64url')])) };
}
function cifra(texto, sub) {
  const eles = Buffer.from(sub.p256dh, 'base64url'), eu = crypto.createECDH('prime256v1'), meu = eu.generateKeys(), sal = crypto.randomBytes(16);
  const hk = (seg, sal, info, n) => Buffer.from(crypto.hkdfSync('sha256', seg, sal, info, n));
  const ikm = hk(eu.computeSecret(eles), Buffer.from(sub.auth, 'base64url'), Buffer.concat([Buffer.from('WebPush: info\0'), eles, meu]), 32);
  const c = crypto.createCipheriv('aes-128-gcm', hk(ikm, sal, 'Content-Encoding: aes128gcm\0', 16), hk(ikm, sal, 'Content-Encoding: nonce\0', 12));
  return Buffer.concat([sal, Buffer.from([0, 0, 16, 0, meu.length]), meu, c.update(Buffer.concat([Buffer.from(texto), Buffer.from([2])])), c.final(), c.getAuthTag()]);
}
async function notifica(req, filtro, msg) { // devolve quantos aparelhos receberam
  const [l] = await banco(['HGETALL', 'so:push']), T = Object.entries(mapa(l)).filter(([, s]) => s && filtro(s));
  if (!T.length) return 0;
  const { jwk, pub } = await chaveSite(), chave = crypto.createPrivateKey({ key: jwk, format: 'jwk' }), site = 'https://' + (req.headers['x-forwarded-host'] || req.headers.host), mortos = [];
  const texto = JSON.stringify(msg), R = await Promise.all(T.map(async ([k, s]) => {
    try {
      const corpo = `${b64('{"typ":"JWT","alg":"ES256"}')}.${b64(JSON.stringify({ aud: new URL(s.endpoint).origin, exp: Math.floor(Date.now() / 1000) + 43200, sub: site }))}`;
      const jwt = `${corpo}.${b64(crypto.sign('sha256', Buffer.from(corpo), { key: chave, dsaEncoding: 'ieee-p1363' }))}`;
      const r = await fetch(s.endpoint, { method: 'POST', headers: { TTL: '86400', Urgency: 'high', 'Content-Encoding': 'aes128gcm', 'Content-Type': 'application/octet-stream', Authorization: `vapid t=${jwt}, k=${pub}` }, body: cifra(texto, s), signal: AbortSignal.timeout(7000) });
      if (r.status === 404 || r.status === 410) mortos.push(k); else if (!r.ok) console.error('push', r.status, (await r.text()).slice(0, 200));
      return r.ok;
    } catch (e) { console.error('push', e.message); return false; }
  }));
  if (mortos.length) await banco(['HDEL', 'so:push', ...mortos]);
  return R.filter(Boolean).length;
}
const corta = (t, n) => { t = limpa(t); return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t; };

const ComConta = {
  /* foto de uma notícia: já chega diminuída do aparelho; some em um dia se ninguém publicar */
  async foto(u, x) {
    const d = String(x.dados || '');
    if (!/^\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(d) || d.length > 480000) throw new Falha(400, 'Não foi possível usar esta foto. Tente outra.');
    await freio('foto:' + u.id, 20, 3600);
    const id = 'f' + crypto.randomBytes(12).toString('hex');
    await banco(['SET', 'so:foto:' + id, JSON.stringify({ por: u.id, d }), 'EX', 86400]);
    return { id };
  },
  async visto(u, x) {
    const ids = (Array.isArray(x.ids) ? x.ids : []).filter(i => typeof i === 'string' && /^[\w-]{1,90}$/.test(i)).slice(0, 60);
    const [j] = await banco(['HGET', 'so:vistos', u.id]), L = ler(j) || [], novos = ids.filter(i => !L.includes(i));
    if (novos.length) await banco(['HSET', 'so:vistos', u.id, JSON.stringify([...L, ...new Set(novos)].slice(-400))], ['INCR', 'so:vv']);
    return { ok: true };
  },
  async votar(u, x) {
    const [j] = await banco(['HGET', 'so:escola', String(x.id || '')]), r = ler(j);
    if (!visivel(r) || r.tipo !== 'enquete') throw new Falha(404, 'Esta enquete não está mais disponível.');
    if (r.validade && r.validade < agora().slice(0, 10)) throw new Falha(403, 'A votação já terminou.');
    if (!Number.isInteger(x.op) || x.op < 0 || x.op >= opcoesDe(r).length) throw new Falha(400, 'Escolha uma das opções.');
    await freio('voto:' + u.id, 60, 3600);
    await banco(['HSET', 'so:votos', r.id + ':' + u.id, x.op], ['INCR', 'so:v']);
    return { ok: true };
  },
  chavePush: async () => ({ chave: (await chaveSite()).pub }),
  async ligarPush(u, x, res, req) {
    const s = x.sub || {}, k = s.keys || {}; let h = '';
    try { const e = new URL(s.endpoint); if (e.protocol === 'https:' && !e.port) h = e.hostname; } catch { /* endereço torto */ }
    if (!CARTEIROS.test(h) || String(s.endpoint).length > 1000 || !/^[\w-]{86,88}$/.test(k.p256dh || '') || !/^[\w-]{21,24}$/.test(k.auth || '')) throw new Falha(400, 'Este navegador não aceita notificações.');
    await freio('push:' + u.id, 20, 3600);
    const id = sha(s.endpoint).slice(0, 32), [l] = await banco(['HGETALL', 'so:push']), meus = Object.entries(mapa(l)).filter(([i, o]) => o?.uid === u.id && i !== id).sort((a, b) => a[1].em < b[1].em ? -1 : 1);
    await banco(['HSET', 'so:push', id, JSON.stringify({ uid: u.id, endpoint: s.endpoint, p256dh: k.p256dh, auth: k.auth, em: agora() })], ...(meus.length > 4 ? [['HDEL', 'so:push', ...meus.slice(0, meus.length - 4).map(([i]) => i)]] : []));
    return { n: await notifica(req, o => o.endpoint === s.endpoint, { t: 'Notificações ligadas', b: 'Os avisos da turma vão chegar aqui.', id: '' }) };
  },
  async desligarPush(u, x) { await banco(['HDEL', 'so:push', sha(String(x.endpoint || '')).slice(0, 32)]); return { ok: true }; },
  /* avisa os celulares da turma, uma vez só por publicação */
  async avisar(u, x, res, req) {
    const q = finge(u, x.como), [j] = await banco(['HGET', 'so:escola', String(x.id || '')]), r = ler(j);
    if (!visivel(r) || !['aviso', 'enquete', 'evento', 'material'].includes(r.tipo) || !(ehAdmin(q) || (papelDe(q) === 'representante' && r.autor === u.id))) return { n: 0 };
    await freio('avisar:' + u.id, 15, 3600);
    const [novo] = await banco(['HSETNX', 'so:avisados', r.id, agora()]);
    if (!novo) return { n: 0 };
    const dia = r.data && r.data.split('-').reverse().slice(0, 2).join('/');
    const m = r.tipo === 'aviso' ? { t: corta(r.titulo, 80), b: corta(r.corpo, 140) } : r.tipo === 'enquete' ? { t: 'Enquete: ' + corta(r.titulo, 70), b: 'Toque para votar.' }
      : r.tipo === 'evento' ? { t: ({ prova: 'Prova marcada: ', trabalho: 'Entrega marcada: ' }[r.categoria] || 'Nova data: ') + corta(r.titulo, 60), b: `Dia ${dia}${r.hora ? ', às ' + r.hora : ''}.${opcoesDe({ opcoes: r.estudar }).length ? ' Veja o que estudar.' : ''}` } : { t: 'Novo material', b: corta(r.titulo, 120) };
    return { n: await notifica(req, () => true, { ...m, id: r.id }) };
  },
  /* folha de um dia, para quem faz a chamada */
  async chamada(u, x) {
    const q = finge(u, x.como), d = String(x.d || ''); diaDaChamada(q, d);
    const L = await turma(), [us, f, ...P] = await banco(['HGETALL', 'so:usuarios'], ['HGET', 'so:dias', d], ...L.map(p => ['HMGET', 'so:pres:' + p.id, d, d + '#c'])), U = Object.values(mapa(us)).filter(Boolean);
    return { feita: ler(f), L: L.map((p, i) => { const c = U.find(y => y.pid === p.id), m = ler(P[i]?.[0]); return { p: p.id, nome: c?.nome || curto(p, L), conta: !!c, s: m?.s || '', n: m?.n || 0, c: ler(P[i]?.[1]) }; }).sort((a, b) => a.nome.localeCompare(b.nome, 'pt-BR')) };
  },
  /* tipo do dia: 'normal', 'parte' (teve só q aulas) ou 'sem' (não teve aula: ninguém leva falta e o dia não entra na conta) */
  async salvarChamada(u, x, res, req) {
    const q = finge(u, x.como), d = String(x.d || ''); diaDaChamada(q, d);
    const t = ['sem', 'parte'].includes(x.t) ? x.t : 'normal', dia = { nome: u.nome, em: agora(), t, motivo: t === 'normal' ? '' : limpa(x.motivo).slice(0, 60) };
    if (t === 'parte') { if (!Number.isInteger(x.q) || x.q < 1 || x.q > 11) throw new Falha(400, 'Diga quantas aulas teve.'); dia.q = x.q; }
    if (t === 'sem') {
      if (!dia.motivo) throw new Falha(400, 'Escolha o motivo.');
      await freio('chamada:' + u.id, 60, 3600);
      await banco(...await limpaDia(d), ['HSET', 'so:dias', d, JSON.stringify(dia)], ['INCR', 'so:v'], ['INCR', 'so:vv']);
      const n = x.avisar && d === diaMenos(0) && (await banco(['HSETNX', 'so:avisados', 'semaula-' + d, agora()]))[0] ? await notifica(req, () => true, { t: 'Hoje não tem aula', b: `Motivo: ${dia.motivo}.`, id: 'chamada' }) : 0;
      return { mudou: 1, n };
    }
    const T = await turma(), M = new Map();
    for (const y of Array.isArray(x.L) ? x.L.slice(0, 90) : []) if (T.some(p => p.id === y?.p)) { const m = marca(y); if (dia.q && m.n > dia.q) throw new Falha(400, `Neste dia teve só ${dia.q} ${dia.q === 1 ? 'aula' : 'aulas'}. Confira quem chegou depois.`); M.set(y.p, m); }
    if (!M.size) throw new Falha(400, 'A chamada está vazia.');
    await freio('chamada:' + u.id, 60, 3600);
    const ids = [...M.keys()], antes = await banco(...ids.map(p => ['HMGET', 'so:pres:' + p, d, d + '#c'])), em = Date.now(), cmds = []; let mudou = 0;
    ids.forEach((p, i) => {
      const a = ler(antes[i]?.[0]), c = ler(antes[i]?.[1]), n = M.get(p); if (mesma(a, n)) return;
      mudou++; cmds.push(['HSET', 'so:pres:' + p, d, JSON.stringify({ ...n, em })]);
      if (!c) return;
      if (c.r !== 'analise') cmds.push(['HDEL', 'so:pres:' + p, d + '#c']); // mudou depois da resposta: a pessoa confere de novo
      else if (mesma(c, n)) cmds.push(['HSET', 'so:pres:' + p, d + '#c', JSON.stringify({ ...c, r: 'aceito', por: u.nome })], ['HDEL', 'so:rep', p + ':' + d]);
      else cmds.push(['HSET', 'so:rep', p + ':' + d, JSON.stringify({ p, d, de: n, s: c.s, n: c.n, txt: c.txt, em: c.em })]);
    });
    await banco(...cmds, ['HSET', 'so:dias', d, JSON.stringify(dia)], ['INCR', 'so:v']);
    let n = 0;
    if (d === diaMenos(0) && (await banco(['HSETNX', 'so:avisados', 'chamada-' + d, agora()]))[0]) {
      const [us] = await banco(['HGETALL', 'so:usuarios']), quem = {}; for (const y of Object.values(mapa(us))) if (y && M.has(y.pid)) quem[y.id] = comoEsta(M.get(y.pid));
      for (const t of new Set(Object.values(quem))) n += await notifica(req, o => quem[o.uid] === t, { t: 'Confira sua presença', b: `Hoje você está ${t}. Toque para confirmar ou reportar um erro.`, id: 'chamada' });
    }
    return { mudou, n };
  },
  /* apaga tudo daquele dia, como se a chamada nunca tivesse sido feita */
  async apagarChamada(u, x) {
    const q = finge(u, x.como), d = String(x.d || ''); if (!ehAdmin(q)) throw new Falha(403, 'Só a administração apaga uma chamada.'); diaDaChamada(q, d);
    await banco(...await limpaDia(d), ['HDEL', 'so:dias', d], ['HDEL', 'so:avisados', 'chamada-' + d, 'semaula-' + d], ['INCR', 'so:v'], ['INCR', 'so:vv']);
    return { ok: true };
  },
  /* a pessoa confirma a própria marcação ou reporta o que acha errado; a marcação só muda depois da análise */
  async responder(u, x, res, req) {
    const d = String(x.d || ''), r = marca(x);
    if (!dataOk(d) || d < diaMenos(7)) throw new Falha(403, 'O prazo para responder é de 7 dias.');
    const [a, b] = await banco(['HGET', 'so:pres:' + u.pid, d], ['HGET', 'so:pres:' + u.pid, d + '#c']), m = ler(a), c = ler(b), rep = u.pid + ':' + d;
    if (!m) throw new Falha(404, 'A chamada deste dia ainda não foi feita.');
    if (c && ['aceito', 'nao'].includes(c.r)) throw new Falha(403, 'Este dia já foi analisado. Se ainda estiver errado, fale com o líder ou o vice.');
    await freio('responder:' + u.id, 40, 3600);
    const igual = mesma(m, r), v = { ...r, r: igual ? 'ok' : 'analise', txt: igual ? '' : corta(x.txt, 140), em: Date.now() };
    await banco(['HSET', 'so:pres:' + u.pid, d + '#c', JSON.stringify(v)], igual ? ['HDEL', 'so:rep', rep] : ['HSET', 'so:rep', rep, JSON.stringify({ p: u.pid, d, de: { s: m.s, n: m.n }, s: v.s, n: v.n, txt: v.txt, em: v.em })], ['INCR', 'so:pv:' + u.id], ['INCR', 'so:vv']);
    if (!igual && !c) {
      const U = Object.values(mapa((await banco(['HGETALL', 'so:usuarios']))[0])).filter(Boolean), L = U.filter(y => y.cargo && y.id !== u.id), vai = (L.length ? L : U.filter(y => y.pid === DONO && y.id !== u.id)).map(y => y.id);
      await notifica(req, o => vai.includes(o.uid), { t: 'Reporte na chamada', b: `${u.nome} reportou um erro. Toque para analisar.`, id: 'chamada' });
    }
    return { ok: true, analise: !igual };
  },
  /* líder, vice ou administração decide um reporte. Ninguém analisa o próprio, a não ser a administração */
  async analisar(u, x, res, req) {
    const q = finge(u, x.como), p = String(x.p || ''), d = String(x.d || '');
    if (!cuida(q)) throw new Falha(403, 'Só o líder, o vice-líder e a administração analisam os reportes.');
    if (!ehAdmin(q) && p === u.pid) throw new Falha(403, 'Você não pode analisar o seu próprio reporte. Peça para o vice, o líder ou a administração.');
    if (!dataOk(d) || !/^\w{1,40}$/.test(p)) throw new Falha(400, 'Reporte inválido.');
    const [a] = await banco(['HGET', 'so:pres:' + p, d + '#c']), c = ler(a);
    if (c?.r !== 'analise') throw new Falha(409, 'Este reporte já foi analisado.');
    const [dj] = await banco(['HGET', 'so:dias', d]), dd = ler(dj); if (x.ok && dd?.q && c.n > dd.q) throw new Falha(400, `Neste dia teve só ${dd.q} aulas, e o reporte fala da ${c.n}ª.`);
    if (c.em !== x.em) throw new Falha(409, 'A pessoa mudou o reporte. Confira de novo.');
    await banco(...(x.ok ? [['HSET', 'so:pres:' + p, d, JSON.stringify({ s: c.s, n: c.n || 0, em: Date.now() })]] : []), ['HSET', 'so:pres:' + p, d + '#c', JSON.stringify({ ...c, r: x.ok ? 'aceito' : 'nao', por: u.nome })], ['HDEL', 'so:rep', p + ':' + d], ['INCR', 'so:v']);
    const dono = Object.values(mapa((await banco(['HGETALL', 'so:usuarios']))[0])).find(y => y?.pid === p);
    if (dono) await notifica(req, o => o.uid === dono.id, { t: x.ok ? 'Reporte aceito' : 'Reporte não aceito', b: `Dia ${d.split('-').reverse().slice(0, 2).join('/')}: ${x.ok ? 'sua presença foi corrigida.' : 'a marcação foi mantida.'}`, id: 'chamada' });
    return { ok: true };
  },
  /* horário: o da semana, a mudança de um dia só e os professores */
  async horario(u, x, res, req) {
    const q = finge(u, x.como); if (!cuida(q)) throw new Falha(403, 'Só o líder, o vice-líder e a administração mudam o horário.');
    const t = String(x.turma || ''); if (!/^[\w-]{1,40}$/.test(t)) throw new Falha(400, 'Turma inválida.');
    const lista = a => { if (!Array.isArray(a) || a.length > 12 || !a.every(i => typeof i === 'string' && /^[\w-]{0,60}$/.test(i))) throw new Falha(400, 'Horário inválido.'); return a; };
    await freio('horario:' + u.id, 60, 3600);
    const E = Object.values(mapa((await banco(['HGETALL', 'so:escola']))[0])).filter(r => r?.tipo === 'horario' && !r.apagado && r.turma === t), em = agora(), hojeD = diaMenos(0), cmds = [];
    const grava = (a, id, r) => cmds.push(['HSET', 'so:escola', a?.id || id, JSON.stringify({ criadoEm: em, ...a, ...r, id: a?.id || id, tipo: 'horario', turma: t, autor: u.id, atualizadoEm: em, ts: Date.now() })]);
    const tinha = E.some(r => r.dia && r.aulas?.some(Boolean));
    let mudou = 0;
    if (x.dias && typeof x.dias === 'object') for (const k of [1, 2, 3, 4, 5]) if (x.dias[k]) {
      const n = lista(x.dias[k]), a = E.find(r => r.dia === k), v = a?.aulas || [];
      if (n.every((i, j) => i === (v[j] || '')) && n.length >= v.length) continue;
      const mu = Object.fromEntries(Object.entries(a?.mudou || {}).filter(([, d]) => d >= diaMenos(7)));
      if (tinha) n.forEach((i, j) => { if (i !== (v[j] || '')) mu[j] = hojeD; });
      grava(a, `hor-${t}-${k}`, { dia: k, aulas: n, mudou: mu }); mudou++;
    }
    if (x.data) {
      if (!dataOk(x.data) || x.data < hojeD) throw new Falha(400, 'Escolha hoje ou um dia que ainda vai chegar.');
      const a = E.find(r => r.data === x.data);
      if (x.normal) { if (a) { cmds.push(['HSET', 'so:escola', a.id, JSON.stringify({ ...a, apagado: true, autor: u.id, atualizadoEm: em, ts: Date.now() })]); mudou++; } }
      else { const n = lista(x.aulas); if (JSON.stringify(n) !== JSON.stringify(a?.aulas)) { grava(a, `hor-${t}-${x.data}`, { data: x.data, aulas: n }); mudou++; } }
    }
    if (x.prof && typeof x.prof === 'object') {
      const p = Object.fromEntries(Object.entries(x.prof).filter(([k]) => /^[\w-]{1,60}$/.test(k)).slice(0, 60).map(([k, v]) => [k, limpa(v).slice(0, 60)])), a = E.find(r => r.prof);
      if (JSON.stringify(p) !== JSON.stringify(a?.prof || {})) { grava(a, `hor-${t}-prof`, { aulas: [], prof: p }); }
    }
    if (cmds.length) await banco(...cmds, ['INCR', 'so:v']);
    let n = 0;
    if (mudou && x.avisar) { n = await notifica(req, () => true, { t: x.data ? 'Mudança no horário' : tinha ? 'O horário mudou' : 'O horário da semana saiu', b: corta(x.texto, 140) || 'Toque para ver.', id: 'horarios' }); }
    return { mudou: cmds.length, n };
  },
  salvar: async (u, x) => ({ r: await salvar(finge(u, x.como), x.r) }),
  async continuar(u, x, res, req) { await visita(req, u, 'Continuou conectado'); return { ok: true }; },
  async senha(u, x, res) {
    await freio('senha:' + u.id, 10, 900);
    if (!await confere(u, x.atual)) throw new Falha(403, 'A senha atual não confere.');
    validaSenha(x.nova); await novaSenha(u, x.nova); delete u.trocar;
    await banco(gravaUsuario(u), ['INCR', 'so:pv:' + u.id]); await abreSessao(res, u);
    return { ok: true };
  },
  async limparPessoal(u) { await banco(['DEL', 'so:p:' + u.id], ['INCR', 'so:pv:' + u.id]); return { ok: true }; },
  async excluir(u, x, res) {
    if (papelDe(u) === 'dono') throw new Falha(403, 'A conta principal não pode ser excluída.');
    await freio('senha:' + u.id, 10, 900);
    if (!await confere(u, x.senha)) throw new Falha(403, 'A senha não confere.');
    await some(u); biscoito(res, '', 0);
    return { ok: true };
  }
};
async function some(u) { // apaga a conta e tudo o que era só dela
  const [vt, ps] = await banco(['HGETALL', 'so:votos'], ['HGETALL', 'so:push']), cmds = [];
  const meus = (vt || []).filter((k, i) => i % 2 === 0 && k.endsWith(':' + u.id)), ap = Object.entries(mapa(ps)).filter(([, s]) => s?.uid === u.id).map(([k]) => k);
  if (meus.length) cmds.push(['HDEL', 'so:votos', ...meus]);
  if (ap.length) cmds.push(['HDEL', 'so:push', ...ap]);
  await banco(['HDEL', 'so:usuarios', u.id], ['HDEL', 'so:nomes', u.pid], ['HDEL', 'so:vistos', u.id], ...cmds, ['DEL', 'so:p:' + u.id, 'so:pv:' + u.id], ['INCR', 'so:v'], ['INCR', 'so:vv']);
}
const alvo = async id => { const [j] = await banco(['HGET', 'so:usuarios', String(id || '')]), u = ler(j); if (!u) throw new Falha(404, 'Essa conta não existe mais.'); if (u.pid === DONO) throw new Falha(403, 'A conta principal não pode ser mudada aqui.'); return u; };
const SoDono = {
  /* recebe um nome por linha; "Nome ou Apelido" aceita os dois */
  async lista(x) {
    const linhas = String(x.texto || '').split(/\r?\n/).map(l => limpa(l.replace(/^\s*\d+\s*[.)-]?\s*/, ''))).filter(Boolean);
    if (linhas.length > 80) throw new Falha(400, 'A lista aceita até 80 nomes.');
    const antes = await turma(), novos = [];
    for (const l of linhas) {
      const [nome, ...ap] = l.split(/\s+ou\s+|\s*\/\s*/i).map(limpa).filter(Boolean);
      if (nome.length > 80 || ![nome, ...ap].every(n => /^[\p{Script=Latin}][\p{Script=Latin}\p{M}'’. -]*$/u.test(n))) throw new Falha(400, `Confira esta linha: “${l.slice(0, 60)}”. Use só letras, um nome por linha.`);
      if (novos.some(p => chaveDe(p.nome) === chaveDe(nome))) throw new Falha(400, `“${nome}” aparece duas vezes. Coloque um sobrenome para diferenciar.`);
      novos.push({ nome, ap: ap.length ? ap : undefined });
    }
    const usados = new Set(), pega = f => { for (const p of novos) if (!p.id) { const o = antes.filter(o => !usados.has(o.id) && f(o, p)); if (o.length === 1) { p.id = o[0].id; usados.add(p.id); } } };
    pega((o, p) => chaveDe(o.nome) === chaveDe(p.nome));
    pega((o, p) => o.id === DONO && partes(NOME_DONO).every((q, i) => partes(p.nome)[i] === q));
    pega((o, p) => o.id !== DONO && partes(o.nome)[0] === partes(p.nome)[0] && novos.filter(n => !n.id && partes(n.nome)[0] === partes(p.nome)[0]).length === 1);
    for (const p of novos) p.id ||= 'p' + crypto.randomBytes(6).toString('hex');
    if (!novos.some(p => p.id === DONO)) novos.unshift(antes.find(p => p.id === DONO));
    const [us] = await banco(['HGETALL', 'so:usuarios']), U = Object.values(mapa(us)).filter(Boolean), cmds = [];
    const fora = U.filter(u => !novos.some(p => p.id === u.pid));
    if (fora.length) throw new Falha(400, `Já tem conta e saiu da lista: ${fora.map(u => u.nome).join(', ')}. Remova a conta antes de tirar o nome.`);
    for (const u of U) { const n = u.apelido || curto(novos.find(p => p.id === u.pid), novos); if (n !== u.nome) cmds.push(gravaUsuario({ ...u, nome: n })); }
    for (const o of antes) if (!novos.some(p => p.id === o.id)) cmds.push(['DEL', 'so:pres:' + o.id]); // saiu da turma: a presença sai junto
    const rep = Object.keys(mapa((await banco(['HGETALL', 'so:rep']))[0])).filter(k => !novos.some(p => k.startsWith(p.id + ':'))); if (rep.length) cmds.push(['HDEL', 'so:rep', ...rep]);
    await banco(['SET', 'so:turma', JSON.stringify(novos)], ...cmds, ['INCR', 'so:v']);
    return { total: novos.length };
  },
  async admin(x) { const u = await alvo(x.id); u.admin = !!x.on; await banco(gravaUsuario(u), ['INCR', 'so:v']); return { ok: true }; },
  async cargo(x) {
    if (!['lider', 'vice'].includes(x.cargo)) throw new Falha(400, 'Cargo inválido.');
    const u = x.id ? await alvo(x.id) : null, [us] = await banco(['HGETALL', 'so:usuarios']), cmds = [];
    for (const o of Object.values(mapa(us))) if (o && o.cargo === x.cargo && o.id !== u?.id) { delete o.cargo; cmds.push(gravaUsuario(o)); }
    if (u) { u.cargo = x.cargo; cmds.push(gravaUsuario(u)); }
    await banco(...cmds, ['INCR', 'so:v']);
    return { ok: true };
  },
  /* muda nome e função de uma conta */
  async modificar(x) {
    const u = await alvo(x.id), L = await turma(), p = L.find(o => o.id === u.pid), nome = limpa(x.nome), cmds = [];
    if (!['aluno', 'lider', 'vice', 'admin'].includes(x.funcao)) throw new Falha(400, 'Função inválida.');
    if (nome.length < 2 || nome.length > 80 || !/^[\p{Script=Latin}][\p{Script=Latin}\p{M}'’. -]*$/u.test(nome)) throw new Falha(400, 'Escreva o nome usando só letras.');
    if (nome !== u.nome) {
      if (L.some(o => o.id !== u.pid && nomesDe(o).some(n => chaveDe(n) === chaveDe(nome)))) throw new Falha(400, 'Já existe outra pessoa com esse nome na lista.');
      const ap = (p?.ap || []).find(n => chaveDe(n) === chaveDe(nome));
      if (p && !ap && chaveDe(p.nome) !== chaveDe(nome)) { p.nome = nome; cmds.push(['SET', 'so:turma', JSON.stringify(L)]); }
      u.nome = ap || nome; u.apelido = ap;
    }
    u.admin = x.funcao === 'admin'; delete u.cargo;
    if (['lider', 'vice'].includes(x.funcao)) {
      const [us] = await banco(['HGETALL', 'so:usuarios']);
      for (const o of Object.values(mapa(us))) if (o && o.cargo === x.funcao && o.id !== u.id) { delete o.cargo; cmds.push(gravaUsuario(o)); }
      u.cargo = x.funcao;
    }
    await banco(...cmds, gravaUsuario(u), ['INCR', 'so:v']);
    return { ok: true };
  },
  async desconectar(x) { const u = await alvo(x.id); u.ver++; await banco(gravaUsuario(u), ['INCR', 'so:v']); return { ok: true }; },
  async limparLog() { await banco(['DEL', 'so:log'], ['INCR', 'so:v']); return { ok: true }; },
  async provisoria(x) {
    const u = await alvo(x.id), L = 'abcdefghjkmnpqrstuvwxyz23456789', senha = Array.from({ length: 8 }, () => L[crypto.randomInt(L.length)]).join('');
    await novaSenha(u, senha); u.trocar = true; await banco(gravaUsuario(u));
    return { senha };
  },
  async remover(x) { await some(await alvo(x.id)); return { ok: true }; }
};

module.exports = async (req, res) => {
  const manda = (s, j) => { res.statusCode = s; res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.setHeader('Cache-Control', 'no-store'); res.end(JSON.stringify(j)); };
  try {
    if (!URL_BANCO || !CHAVE_BANCO) throw new Falha(503, 'Falta conectar o banco de dados.', 'BANCO');
    if (req.method === 'GET') {
      const u = await quem(req);
      if (!u) throw new Falha(401, 'Entre para continuar.', 'ENTRAR');
      const q = new URL(req.url, 'http://x').searchParams, f = q.get('foto');
      if (f !== null) {
        const [j] = FOTO.test(f) ? await banco(['GET', 'so:foto:' + f]) : [null], o = ler(j);
        if (!o) throw new Falha(404, 'Foto não encontrada.');
        res.statusCode = 200; res.setHeader('Content-Type', 'image/jpeg'); res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
        return res.end(Buffer.from(o.d, 'base64'));
      }
      return manda(200, await dados(u, q.get('v'), q.get('como')));
    }
    if (req.method !== 'POST') throw new Falha(405, 'Método não aceito.');
    const o = req.headers.origin;
    if (!/^application\/json/.test(req.headers['content-type'] || '') || (o && new URL(o).host !== (req.headers['x-forwarded-host'] || req.headers.host))) throw new Falha(403, 'Pedido recusado.');
    let x; try { x = typeof req.body === 'string' ? JSON.parse(req.body) : req.body; } catch { x = null; }
    if (!x || typeof x !== 'object') throw new Falha(400, 'Pedido inválido.');
    const tem = (obj, k) => Object.prototype.hasOwnProperty.call(obj, k);
    if (tem(SemConta, x.acao)) return manda(200, await SemConta[x.acao](req, res, x));
    const u = await quem(req);
    if (!u) throw new Falha(401, 'Entre de novo para continuar.', 'ENTRAR');
    if (tem(ComConta, x.acao)) return manda(200, await ComConta[x.acao](u, x, res, req));
    if (tem(SoDono, x.acao)) { if (papelDe(u) !== 'dono') throw new Falha(403, 'Só o administrador principal pode fazer isto.'); return manda(200, await SoDono[x.acao](x)); }
    throw new Falha(400, 'Pedido desconhecido.');
  } catch (e) {
    if (e instanceof Falha) return manda(e.status, { erro: e.message, cod: e.cod });
    console.error(e);
    manda(500, { erro: 'O servidor teve um problema. Tente de novo em instantes.' });
  }
};
