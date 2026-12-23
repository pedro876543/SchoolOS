/* SchoolOS: servidor do site (função da Vercel).
   Guarda contas e conteúdo em um banco Redis (Upstash) e decide quem pode mudar o quê.
   Nenhuma regra importante depende da tela: tudo é conferido aqui de novo. */
const crypto = require('crypto');

const DONO = 'dono';                   // identificador fixo do administrador principal
const NOME_DONO = 'Pedro Henrique';    // administrador principal; CODIGO_ADMIN é opcional e serve para recuperar a senha
const DIAS = 60;               // tempo que a pessoa fica conectada no aparelho
const URL_BANCO = process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL;
const CHAVE_BANCO = process.env.KV_REST_API_TOKEN || process.env.UPSTASH_REDIS_REST_TOKEN;

const PESSOAIS = ['tarefa', 'nota', 'lembrete', 'meta', 'favorito', 'perfil'];
const DA_ESCOLA = ['disciplina', 'turma', 'categoria', 'horario'];
const CAMPOS = { // o que aluno e representante podem preencher
  aviso: ['titulo', 'corpo', 'categoria', 'validade', 'fonte'],
  evento: ['titulo', 'categoria', 'data', 'fim', 'hora', 'aula', 'disciplina', 'descricao', 'fonte'],
  material: ['titulo', 'formato', 'url', 'conteudo', 'disciplina', 'professor', 'assunto', 'descricao', 'fonte']
};
const MOTIVOS = ['Informação errada', 'Desatualizado', 'Link não funciona', 'Conteúdo inadequado', 'Expõe dados de alguém'];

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

function conferido(r) { // evita que um registro torto quebre a tela dos outros
  const vazioOuData = k => r[k] == null || r[k] === '' || dataOk(r[k]);
  if (['evento', 'lembrete'].includes(r.tipo) && !dataOk(r.data)) throw new Falha(400, 'Data inválida.');
  if (!['data', 'fim', 'validade', 'prazo'].every(vazioOuData)) throw new Falha(400, 'Data inválida.');
  if ((CAMPOS[r.tipo] || ['tarefa', 'nota', 'lembrete', 'meta'].includes(r.tipo)) && !limpa(r.titulo)) throw new Falha(400, 'Falta o título.');
  if (['disciplina', 'turma', 'categoria'].includes(r.tipo) && !limpa(r.nome)) throw new Falha(400, 'Falta o nome.');
  if (r.tipo === 'horario' && !Array.isArray(r.aulas)) throw new Falha(400, 'Horário inválido.');
  if (r.tipo === 'material' && r.formato === 'link' && !/^https:\/\//.test(r.url || '')) throw new Falha(400, 'O link precisa começar com https://');
  if (CAMPOS[r.tipo] && !['oficial', 'aluno', 'revisao', 'recusado'].includes(r.status)) throw new Falha(400, 'Situação inválida.');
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
        for (const c of CAMPOS[r.tipo]) novo[c] = String(r[c] ?? '').slice(0, c === 'conteudo' || c === 'corpo' ? 6000 : 600);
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
  await banco(['HSET', 'so:escola', novo.id, JSON.stringify(novo)], ['INCR', 'so:v']);
  return novo;
}

async function dados(real, v, como) {
  const u = finge(real, como);
  const [g, p] = await banco(['GET', 'so:v'], ['GET', 'so:pv:' + u.id]), atual = `${g || 0}.${p || 0}`;
  if (v === atual) return { v, igual: true };
  const L = papelDe(u) === 'dono' ? await turma() : null, lg = L ? (await banco(['LRANGE', 'so:log', 0, 299]))[0] : [];
  const [e, m, us] = await banco(['HGETALL', 'so:escola'], ['HGETALL', 'so:p:' + u.id], ['HGETALL', 'so:usuarios']);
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
  return {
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
const ComConta = {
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
const some = u => banco(['HDEL', 'so:usuarios', u.id], ['HDEL', 'so:nomes', u.pid], ['DEL', 'so:p:' + u.id, 'so:pv:' + u.id], ['INCR', 'so:v']);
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
      const q = new URL(req.url, 'http://x').searchParams; return manda(200, await dados(u, q.get('v'), q.get('como')));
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
