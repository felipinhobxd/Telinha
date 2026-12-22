const $ = id => document.getElementById(id);
const profiles = {
  smooth: [1920, 1080, 60, 12_000_000, 'motion'],
  light: [1280, 720, 60, 6_000_000, 'motion'],
  text: [1920, 1080, 30, 8_000_000, 'detail'],
  basic: [1280, 720, 30, 4_000_000, 'motion'],
};
// Níveis do modo automático: escala de resolução, bitrate e FPS relativos ao perfil base.
// A adaptação é por conexão (via setParameters), sem renegociar nem afetar os outros espectadores.
const autoSteps = [
  { scale: 1, rate: 1, fps: 1 },
  { scale: 1.5, rate: 0.65, fps: 1 },
  { scale: 2, rate: 0.45, fps: 0.75 },
  { scale: 3, rate: 0.3, fps: 0.6 },
];
const invitation = new URLSearchParams(location.hash.slice(1)).get('sala');
const video = $('video');
let session;
let busy = false;
let cloud;

const hosted = document.body.hasAttribute('data-hosted');
// systemAudio ('include') só é respeitado no Chrome/Edge de desktop; em outros navegadores
// (Firefox, Safari, iOS e Android) a opção seria ignorada em silêncio pelo navegador.
const supportsSystemAudio = Boolean(window.chrome)
  && !/Android|iPhone|iPad|iPod/i.test(navigator.userAgent)
  && !(navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

function wake() {
  const current = session;
  if (!current) return;
  if (current.polling) { current.dirty = true; return; }
  clearTimeout(current.timer);
  current.timer = setTimeout(() => poll(current), 15);
}
let cloudFailed = false;
async function initCloud() {
  $('start').disabled = true;
  try {
    cloud = await import('./cloud.js');
    await cloud.login(event => {
      wake();
      if (!event?.payload?.room) contacts().catch(()=>{});
    });
    cloudFailed = false;
    await contacts(true);
    if ($('start').textContent === 'Tentar novamente') {
      $('start').textContent = invitation ? 'Entrar na transmissão' : 'Compartilhar tela';
    }
  } catch {
    // Falha de entrada não pode deixar a UI morta: reabilita o botão para tentar de novo.
    cloudFailed = true;
    $('start').disabled = false;
    $('start').textContent = 'Tentar novamente';
    error('Falha ao entrar. Verifique a conexão e tente novamente.');
  }
}

function status(message, live = false) {
  $('status').textContent = message;
  $('status').classList.toggle('live', live);
}

function error(message = '') {
  $('error').hidden = !message;
  $('error').textContent = message;
}

async function api(path, data = {}, keepalive = false) {
  if (hosted) return cloud.call(path, data);
  const response = await fetch('/api/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data), keepalive, signal: AbortSignal.timeout(8000),
  });
  const result = await response.json().catch(() => {
    throw new Error('O endereço da sala está indisponível.');
  });
  if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status });
  return result;
}

function request(current, path, data, keepalive) {
  const { id, key, generation } = current;
  return api(path, { id, key, generation, ...data }, keepalive);
}

function showVideo(stream) {
  // Toda exibição parte dos controles desligados: o fallback ativado por uma falha de play não persiste.
  video.controls = false;
  video.srcObject = stream;
  video.muted = true;
  video.hidden = !stream;
  $('placeholder').hidden = !!stream;
  $('stageBar').hidden = !stream;
  $('sound').hidden = !invitation || !stream?.getAudioTracks().length;
  $('sound').textContent = 'Ativar som';
  $('metrics').textContent = '';
  if (stream) video.play().catch(() => {
    if (video.srcObject === stream) video.controls = true;
  });
}

function closePeer(current, generation, silent = false) {
  const connection = current.peers.get(generation);
  current.peers.delete(generation);
  if (!silent && connection?.control?.readyState === 'open') connection.control.send('bye');
  clearTimeout(connection?.retry);
  // Desliga os eventos antes de fechar: nenhum callback disparado depois da morte do pc.
  if (connection) {
    connection.pc.onicecandidate = null;
    connection.pc.onconnectionstatechange = null;
    connection.pc.ontrack = null;
    connection.pc.ondatachannel = null;
  }
  connection?.pc.close();
  if (!current.stream) showVideo(null);
  clearTimeout(connection?.timeout);
}

function estimate() {
  const n = Math.max(1, session?.peers.size || 0);
  const rate = (profiles[$('quality').value] || profiles.smooth)[3] / 1e6 + ($('audio').checked ? .128 : 0);
  $('upload').textContent = 'Upload recomendado para ' + n + (n === 1 ? ' pessoa' : ' pessoas') +
    ' • ' + Math.ceil(rate * n * 1.15) + ' Mbps';
}
$('audio').onchange = estimate;
// Sem suporte a áudio da tela, desabilita a opção com uma explicação em vez de ignorá-la.
if (!supportsSystemAudio) {
  const reason = 'Áudio da tela só funciona no Chrome ou Edge no desktop.';
  $('audio').disabled = true;
  $('audio').title = reason;
  $('audio').parentElement.title = reason;
}
estimate();

function updateHostStatus(current) {
  estimate();
  const peers = [...current.peers.values()];
  const live = peers.filter(({ pc }) => pc.connectionState === 'connected').length;
  $('viewers').textContent = live + ' de 4 assistindo';
  if (live) status('Transmitindo ao vivo', true);
  else if (peers.some(({ pc }) => ['new', 'connecting'].includes(pc.connectionState))) status('Conectando os PCs…');
  else if (peers.length) status('Aguardando reconexão');
  else if (desktopKey && !publicUrl) status($('internet').checked ? 'Preparando convite…' : 'Ative o convite pela internet');
  else status('Aguardando alguém entrar');
}

function end(message = '') {
  const current = session;
  if (!current) return;
  session = null;
  lastPeople = undefined;
  $('people').hidden = true;
  estimate();
  video.closest('.stage').classList.remove('expanded');
  $('full').textContent = 'Tela cheia';
  clearTimeout(current.timer);
  for (const generation of current.peers.keys()) closePeer(current, generation);
  $('viewers').hidden = true;
  current.stream?.getTracks().forEach(track => track.stop());
  // No modo hospedado, usa keepalive para o servidor remover o assento mesmo durante o fechamento da página.
  void (hosted ? cloud.bye('leave', {}) : request(current, 'leave', {}, true)).catch(() => {});
  showVideo(null);
  $('invite').hidden = true;
  $('stop').hidden = true;
  $('start').hidden = false;
  $('quality').disabled = false;
  $('audio').disabled = !supportsSystemAudio;
  status(invitation ? 'Fora da transmissão' : 'Pronto para transmitir');
  error(message);
}

function peerError(current, connection, issue) {
  if (session !== current || current.peers.get(connection.generation) !== connection || issue.status === 409) return;
  error(issue.message || 'Falha na comunicação entre os PCs.');
}

async function applyEncoding(sender, profile, step = autoSteps[0]) {
  const [, , fps, maxBitrate, hint] = profile;
  const params = sender.getParameters();
  if (!params.encodings?.length) params.encodings = [{}];
  params.encodings[0].maxBitrate = Math.round(maxBitrate * step.rate);
  params.encodings[0].maxFramerate = Math.round(fps * step.fps);
  params.encodings[0].scaleResolutionDownBy = step.scale;
  params.degradationPreference = hint === 'motion' ? 'maintain-framerate' : 'maintain-resolution';
  await sender.setParameters(params);
}

function captureLimits([width, height, fps]) {
  return { width: { max: width }, height: { max: height }, frameRate: { ideal: fps, max: fps } };
}

$('quality').onchange = async event => {
  const current = session;
  estimate();
  if (!current?.stream) return;
  const select = event.target;
  select.disabled = true;
  // 'auto' mantém a captura atual e devolve cada conexão ao nível máximo; o controlador assume a partir daí.
  const profile = profiles[select.value] || current.profile;
  const track = current.stream.getVideoTracks()[0];
  try {
    await track.applyConstraints(captureLimits(profile));
    if (session !== current) return;
    current.profile = profile;
    track.contentHint = profile[4];
    const senders = [...current.peers.values()].flatMap(peer => peer.pc.getSenders())
      .filter(sender => sender.track === track);
    const results = await Promise.allSettled(senders.map(sender => applyEncoding(sender, profile)));
    if (session === current) {
      error(results.some(result => result.status === 'rejected')
        ? 'Algumas conexões mantiveram os limites anteriores.' : '');
    }
  } catch {
    if (session !== current) return;
    select.value = Object.keys(profiles).find(name => profiles[name] === current.profile);
    error('A fonte não aceitou a mudança de qualidade.');
  } finally {
    if (session === current) select.disabled = false;
  }
};

function stereo(description) {
  const lines = description.sdp.split('\r\n');
  const opus = lines.map(line => /^a=rtpmap:(\d+) opus\/48000\/2$/i.exec(line)).find(Boolean);
  if (!opus) return description;
  const prefix = 'a=fmtp:' + opus[1] + ' ';
  const index = lines.findIndex(line => line.startsWith(prefix));
  const params = index < 0 ? [] : lines[index].slice(prefix.length).split(';')
    .filter(value => !/^\s*(stereo|maxaveragebitrate)\s*=/i.test(value));
  const fmtp = prefix + [...params, 'stereo=1', 'maxaveragebitrate=128000'].join(';');
  if (index < 0) lines.splice(lines.indexOf(opus[0]) + 1, 0, fmtp);
  else lines[index] = fmtp;
  return { type: description.type, sdp: lines.join('\r\n') };
}

function preferH264(transceiver) {
  const codecs = RTCRtpReceiver.getCapabilities?.('video')?.codecs;
  if (!transceiver?.setCodecPreferences || !codecs) return;
  const rank = codec => codec.mimeType.toLowerCase() === 'video/h264' ? 0 : 1;
  try { transceiver.setCodecPreferences([...codecs].sort((a,b) => rank(a) - rank(b))); }
  catch { /* Keep browser defaults on older implementations. */ }
}

async function offer(connection, restart = false) {
  const { pc, send } = connection;
  if (pc.signalingState !== 'stable') return;
  if (restart) pc.restartIce?.();
  await pc.setLocalDescription(await pc.createOffer({ iceRestart: restart }));
  await send('offer', stereo(pc.localDescription));
}

function recover(current, connection) {
  clearTimeout(connection.retry);
  connection.retry = setTimeout(async () => {
    const { pc, generation } = connection;
    if (session !== current || current.peers.get(generation) !== connection || pc.connectionState === 'connected') return;
    if (connection.attempts >= 3) {
      if (invitation) return end('Conexão perdida. Entre novamente.');
      // O anfitrião reconstrói a conexão do zero (novo peer + nova oferta) antes de desistir,
      // sem encerrar a sessão do espectador e sem obrigá-lo a criar outra sala.
      if ((current.rebuilds.get(generation) || 0) < 2) {
        current.rebuilds.set(generation, (current.rebuilds.get(generation) || 0) + 1);
        closePeer(current, generation, true);
        wake();
        return;
      }
      error('Um espectador perdeu a conexão. Peça para entrar novamente.');
      return;
    }
    connection.attempts++;
    status('Tentando reconectar…');
    try {
      if (hosted) {
        const servers = await cloud.ice(current).catch(() => null);
        if (servers) pc.setConfiguration({iceServers:servers});
      }
      if (current.stream) await offer(connection, true);
      else await connection.send('restart', {});
    } catch (issue) { peerError(current, connection, issue); }
    recover(current, connection);
  }, (connection.attempts ? 7000 : 2000) + Math.random() * 800);
}

async function connect(current, generation) {
  if (hosted) {
    try { await cloud.ice(current); }
    catch {
      current.iceServers = [{urls:'stun:stun.cloudflare.com:3478'}];
      error('TURN indisponível. Tentando conexão direta.');
    }
    if (session !== current) return;
  }
  const pc = new RTCPeerConnection({ iceServers: current.iceServers });
  const connection = {
    pc, generation, offset: 0, queuedIce: [], sending: Promise.resolve(),
    seen: new Map(), failures: 0, auto: { level: 0, bad: 0, good: 0 },
  };
  current.peers.set(generation, connection);
  connection.attempts = 0;
  const send = (type, data) => {
    connection.sending = connection.sending.catch(() => {}).then(() => {
      if (session !== current || current.peers.get(connection.generation) !== connection) return;
      return request(current, 'signal', { generation, signal: { type, data } });
    });
    connection.sending.catch(issue => peerError(current, connection, issue));
    return connection.sending;
  };
  connection.send = send;
  pc.onicecandidate = ({ candidate }) => {
    if (candidate) void send('ice', candidate.toJSON());
  };
  pc.onconnectionstatechange = () => {
    if (session !== current || current.peers.get(connection.generation) !== connection) return;
    const state = pc.connectionState;
    if (state === 'connected') {
      clearTimeout(connection.retry);
      clearTimeout(connection.timeout);
      connection.attempts = 0;
      current.rebuilds?.delete(generation);
      if (invitation) status('Assistindo ao vivo', true);
      error();
    } else if (state === 'failed' || state === 'disconnected') {
      recover(current, connection);
    }
    if (current.stream) updateHostStatus(current);
  };
  connection.timeout = setTimeout(() => recover(current, connection), 20000);
  const attachControl = channel => {
    connection.control = channel;
    channel.onmessage = ({ data }) => {
      if (typeof data !== 'string' || session !== current || current.peers.get(generation) !== connection) return;
      if (data === 'bye') {
        if (invitation) end('A transmissão foi encerrada.');
        else closePeer(current, generation);
        return;
      }
      // Relatório de qualidade do espectador: { t:'q', l: perda de pacotes, r: RTT em segundos }.
      if (data.charCodeAt(0) === 123) {
        try {
          const report = JSON.parse(data);
          if (report.t === 'q' && Number.isFinite(+report.l) && Number.isFinite(+report.r)) {
            connection.remote = { loss: Math.min(1, Math.max(0, +report.l)), rtt: Math.max(0, +report.r), at: Date.now() };
          }
        } catch { /* O canal carrega apenas 'bye' e relatórios de qualidade. */ }
      }
    };
  };
  if (current.stream) attachControl(pc.createDataChannel('control'));
  else pc.ondatachannel = event => attachControl(event.channel);
  const remote = new MediaStream();
  pc.ontrack = ({ track }) => {
    remote.addTrack(track);
    // O anfitrião mantém a prévia local: o stream remoto nunca substitui a própria tela em transmissão.
    if (current.stream) return;
    if (remote.getVideoTracks().length) {
      if (video.srcObject !== remote) showVideo(remote);
      else $('sound').hidden = !remote.getAudioTracks().length;
    }
  };
  if (current.stream) updateHostStatus(current);
  else status('Conectando os PCs…');
  if (current.stream) {

    for (const track of current.stream.getTracks()) {
      const sender = pc.addTrack(track, current.stream);
      if (track.kind !== 'video') continue;
      preferH264(pc.getTransceivers().find(t => t.sender === sender));
      await applyEncoding(sender, current.profile).catch(() => {
        error('O navegador está usando a qualidade automática.');
      });
    }
    await offer(connection);
  }
  return connection;
}

async function acceptSignal(connection, { type, data }) {
  const { pc, queuedIce, send } = connection;
  if (type === 'restart') {
    // Um pedido de reinicialização durante uma negociação em curso não pode ser perdido:
    // guarda o pedido e executa quando a sinalização voltar ao estado estável.
    connection.pendingRestart = true;
    if (pc.signalingState === 'stable') {
      connection.pendingRestart = false;
      await offer(connection, true);
    }
    return;
  }
  if (type === 'ice') {
    if (!pc.remoteDescription) {
      // Candidatos que chegam antes da descrição remota esperam em fila; acima do limite,
      // descarta com aviso no console para não perder o rastro do diagnóstico.
      if (queuedIce.length < 512) queuedIce.push(data);
      else console.warn('Telinha: fila de candidatos ICE cheia (512); candidato descartado.', data);
    } else await pc.addIceCandidate(data);
  } else {
    await pc.setRemoteDescription(data);
    for (const candidate of queuedIce.splice(0)) await pc.addIceCandidate(candidate);
    if (type === 'offer') {
      await pc.setLocalDescription(await pc.createAnswer());
      await send('answer', stereo(pc.localDescription));
    }
  }
  if (connection.pendingRestart && pc.signalingState === 'stable') {
    connection.pendingRestart = false;
    await offer(connection, true);
  }
}

// Aplica sinais em ordem, avançando o offset apenas quando o sinal foi realmente aplicado.
// Falhas são re-tentadas no próximo ciclo (o servidor reenvia a partir do offset);
// um sinal definitivamente quebrado é descartado após 3 tentativas e dispara recuperação,
// para nunca travar a fila nem perder ofertas/respostas silenciosamente.
async function applySignals(connection, signals, accept = acceptSignal) {
  let poison = false;
  for (const signal of signals) {
    const key = signal.type + '|' + JSON.stringify(signal.data);
    if (connection.seen.has(key)) { connection.offset++; continue; }
    try {
      await accept(connection, signal);
    } catch {
      connection.failures = (connection.failures || 0) + 1;
      if (connection.failures < 3) break;
      connection.failures = 0;
      connection.offset++;
      poison = true;
      break;
    }
    // Deduplicação como LRU: reinsert renova a posição e o mais antigo sai ao estourar o cap,
    // sem jamais limpar o conjunto inteiro (o que reabriria sinais já aplicados).
    connection.seen.delete(key);
    connection.seen.set(key, true);
    if (connection.seen.size > 2000) connection.seen.delete(connection.seen.keys().next().value);
    connection.failures = 0;
    connection.offset++;
  }
  return poison;
}

async function poll(current) {
  if (session !== current || current.polling) return;
  current.polling = true;
  current.dirty = false;
  try {
    const offsets = Object.fromEntries([...current.peers].map(([generation, peer]) => [generation, peer.offset]));
    const activePeers = [...current.peers.values()];
    const negotiating = activePeers.some(peer => peer.pc.connectionState !== 'connected');
    const revisionToWaitFor = negotiating ? undefined : current.revision;
    const result = await request(current, 'state', { offsets, revision: revisionToWaitFor });
    const { peers, revision } = result;
    if (session !== current) return;
    if (result.people) showPeople(current, result.people);
    if (result.status === 'pending') status('Aguardando aprovação');
    current.revision = revision;
    current.failures = 0;
    current.connectionLostAt = null;
    if (session !== current) return;
    if (current.offline) {
      current.offline = false;
      error();
    }
    const active = new Set(peers.map(peer => peer.generation));
    for (const generation of current.peers.keys()) {
      if (!active.has(generation)) closePeer(current, generation);
    }
    await Promise.all(peers.map(async ({ generation, signals }) => {
      let connection = current.peers.get(generation);
      if (!connection) {
        try {
          connection = await connect(current, generation);
        } catch (issue) {
          if (session === current) {
            closePeer(current, generation);
            if (issue.status !== 409) error(issue.message);
          }
          return;
        }
      }
      if (session !== current) return;
      if (await applySignals(connection, signals)) {
        if (session !== current) return;
        peerError(current, connection, { message: 'Um sinal de vídeo não pôde ser aplicado. Tentando recuperar a conexão.' });
        recover(current, connection);
      }
    }));
    if (session === current && current.stream) updateHostStatus(current);
  } catch (issue) {
    if (session !== current) return;
    const alive = [...current.peers.values()].some(({pc}) => pc.connectionState === 'connected');
    if (issue.removed || (issue.status === 404 && !alive)) return end(issue.message);
    if (!alive && invitation && current.connectionLostAt && Date.now() - current.connectionLostAt > 45000) {
      return end('A sala ficou indisponível. Peça um novo convite.');
    }
    current.connectionLostAt ??= Date.now();
    current.failures = (current.failures || 0) + 1;
    current.offline = true;
    error('Conexão com a sala interrompida. Tentando novamente…');
  }
  if (session !== current) return;
  current.polling = false;
  const pending = [...current.peers.values()].some(peer => peer.pc.connectionState !== 'connected');
  const delay = current.failures ? Math.min(4000, current.failures * 750) : pending ? 120 : 10;
  const interval = hosted && !current.failures ? (current.dirty ? 15 : pending ? 1200 : 8000) : delay;
  current.timer = setTimeout(() => poll(current), interval);
}

$('start').onclick = async () => {
  if (busy || session) return;
  // Após uma falha de entrada, o botão primeiro refaz o login antes de abrir a sala.
  if (cloudFailed) { initCloud(); return; }
  busy = $('start').disabled = true;
  error();
  let stream;
  try {
    if (invitation) {
      const joined = await api('join', { id: invitation });
      session = { ...joined, id: invitation, peers: new Map(), rebuilds: new Map() };
      $('stop').textContent = 'Sair';
    } else {
      if (!navigator.mediaDevices?.getDisplayMedia) throw new Error('Abra o app em HTTPS ou em localhost usando Chrome ou Edge.');
      $('quality').disabled = true;
      const profile = profiles[$('quality').value] || profiles.smooth;
      const hint = profile[4];
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: captureLimits(profile),
        audio: $('audio').checked && { channelCount: 2, echoCancellation: false, noiseSuppression: false, autoGainControl: false },
        systemAudio: $('audio').checked ? 'include' : 'exclude',
      });
      const track = stream.getVideoTracks()[0];
      track.contentHint = hint;
      const created = await api('create', { key: desktopKey || '' });
      session = { ...created, stream, profile, peers: new Map(), rebuilds: new Map() };
      track.addEventListener('ended', () => end(), { once: true });
      if (track.readyState === 'ended') return end('O compartilhamento foi interrompido.');
      refreshInvite();
      $('viewers').hidden = false;
      updateHostStatus(session);
      $('hint').textContent = stream.getAudioTracks().length
        ? 'O áudio da fonte selecionada está incluído.'
        : 'Esta transmissão está sem áudio da tela.';
      $('audio').disabled = true;
      showVideo(stream);
      updateHostStatus(session);
    }
    $('start').hidden = true;
    $('stop').hidden = false;
    void poll(session);
  } catch (issue) {
    stream?.getTracks().forEach(track => track.stop());
    error(issue.name === 'NotAllowedError' ? 'Compartilhamento cancelado. Escolha a tela ou janela para começar.' : issue.message);
  } finally {
    $('quality').disabled = false;
    busy = $('start').disabled = false;
  }
};

$('stop').onclick = () => {
  end();
  if (!invitation) $('hint').textContent = 'O convite aparece depois que você escolher a tela.';
};

$('copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('link').value);
    $('copy').textContent = 'Link copiado';
    setTimeout(() => { $('copy').textContent = 'Copiar link'; }, 1600);
  } catch {
    $('link').select();
    error('Use Ctrl+C para copiar o link selecionado.');
  }
};

$('sound').onclick = () => {
  video.muted = !video.muted;
  $('sound').textContent = video.muted ? 'Ativar som' : 'Silenciar';
  video.play().catch(() => { error('Use o botão novamente para ativar a reprodução.'); });
};
$('full').onclick = () => {
  const stage = video.closest('.stage');
  const expand = () => {
    if (video.webkitEnterFullscreen) {
      try { video.webkitEnterFullscreen(); return; } catch { /* CSS fallback */ }
    }
    const expanded = stage.classList.toggle('expanded');
    $('full').textContent = expanded ? 'Voltar' : 'Tela cheia';
  };
  if (document.fullscreenElement) document.exitFullscreen().catch(expand);
  else if (stage.requestFullscreen && document.fullscreenEnabled) stage.requestFullscreen().catch(expand);
  else expand();
};

async function measureVideo(peer) {
  const reports = await peer.pc.getStats();
  const direction = invitation ? 'inbound-rtp' : 'outbound-rtp';
  for (const report of reports.values()) {
    if (report.type !== direction || report.kind !== 'video' || !report.frameWidth) continue;
    const bytes = invitation ? report.bytesReceived : report.bytesSent;
    const previous = peer.sample;
    peer.sample = { bytes, time: report.timestamp };
    const elapsed = report.timestamp - previous?.time;
    const mbps = elapsed > 0 ? Math.max(0, bytes - previous.bytes) * 8 / elapsed / 1000 : null;
    return { width: report.frameWidth, height: report.frameHeight, fps: report.framesPerSecond, mbps };
  }
}

function connectionLabel({ loss, rtt }) {
  if (loss > 0.05 || rtt > 0.3) return 'Instável';
  if (loss > 0.02 || rtt > 0.15) return 'Boa';
  return 'Ótima';
}

// Mede perda de pacotes e RTT pela direção informada ('inbound-rtp' no espectador,
// 'remote-inbound-rtp' no anfitrião, que recebe as métricas reportadas pelo outro lado).
async function sampleStats(pc, direction) {
  const reports = await pc.getStats();
  let loss = null;
  let rtt = null;
  for (const report of reports.values()) {
    if (report.type === direction && report.kind === 'video' && Number.isFinite(report.fractionLost)) loss = report.fractionLost;
    if (report.type === 'candidate-pair' && (report.nominated || report.selected) && report.state === 'succeeded'
      && Number.isFinite(report.currentRoundTripTime)) rtt = report.currentRoundTripTime;
  }
  if (loss == null && rtt == null) return null;
  return { loss: loss ?? 0, rtt: rtt ?? 0 };
}

// Decisão pura do modo automático: dois ciclos ruins rebaixam; 30 s estáveis sobem um nível.
// A histerese evita alternância de qualidade.
function autoStep(sample, state = {}) {
  const level = state.level || 0;
  const bad = (sample.loss ?? 0) > 0.05 || (sample.rtt ?? 0) > 0.3;
  if (bad) {
    const strikes = (state.bad || 0) + 1;
    return { level: strikes >= 2 ? Math.min(autoSteps.length - 1, level + 1) : level, bad: strikes >= 2 ? 0 : strikes, good: 0 };
  }
  const good = (state.good || 0) + 1;
  return { level: good >= 6 ? Math.max(0, level - 1) : level, bad: 0, good: good >= 6 ? 0 : good };
}

// Sonda cada conexão a cada 5 s: no espectador, envia o relatório pelo canal de controle;
// no anfitrião, combina o relatório recebido com as próprias estatísticas e, no modo
// automático, ajusta bitrate/escala/FPS daquela conexão sem renegociar.
setInterval(async () => {
  const current = session;
  if (!current || current.probing) return;
  const connected = [...current.peers.values()].filter(peer => peer.pc.connectionState === 'connected');
  if (!connected.length) return;
  current.probing = true;
  try {
    await Promise.allSettled(connected.map(async peer => {
      const local = await sampleStats(peer.pc, invitation ? 'inbound-rtp' : 'remote-inbound-rtp').catch(() => null);
      const reported = invitation ? null : (Date.now() - (peer.remote?.at || 0) < 15000 ? peer.remote : null);
      const sample = invitation ? local : (reported || local);
      if (!sample) return;
      peer.quality = connectionLabel(sample);
      if (invitation) {
        if (peer.control?.readyState === 'open') peer.control.send(JSON.stringify({ t: 'q', l: sample.loss, r: sample.rtt }));
        return;
      }
      if ($('quality').value !== 'auto') return;
      const previous = peer.auto?.level || 0;
      peer.auto = autoStep(sample, peer.auto);
      if (peer.auto.level === previous && peer.tuned) return;
      peer.tuned = true;
      const step = autoSteps[peer.auto.level];
      await Promise.allSettled(peer.pc.getSenders()
        .filter(sender => sender.track?.kind === 'video')
        .map(sender => applyEncoding(sender, current.profile, step)));
    }));
  } finally { current.probing = false; }
}, 5000);

setInterval(async () => {
  const current = session;
  if (!current || video.hidden || current.measuring) return;
  current.measuring = true;
  const peers = [...current.peers.values()].filter(peer => peer.pc.connectionState === 'connected');
  const results = await Promise.allSettled(peers.map(measureVideo));
  current.measuring = false;
  if (session !== current) return;
  const samples = results.map(result => result.value).filter(Boolean);
  const labels = [];
  const sizes = new Set(samples.map(sample => sample.width + ' × ' + sample.height));
  if (sizes.size === 1) labels.push([...sizes][0]);
  else if (sizes.size > 1) {
    const heights = samples.map(sample => sample.height);
    labels.push(Math.min(...heights) + '–' + Math.max(...heights) + 'p');
  }
  else if (!samples.length && video.videoWidth) labels.push('Prévia ' + video.videoWidth + ' × ' + video.videoHeight);
  const rates = samples.map(sample => sample.fps).filter(Number.isFinite).map(Math.round);
  if (rates.length) {
    const low = Math.min(...rates);
    const high = Math.max(...rates);
    labels.push((low === high ? low : low + '–' + high) + ' FPS');
  }
  if (samples.length && samples.every(sample => Number.isFinite(sample.mbps))) {
    const total = samples.reduce((sum, sample) => sum + sample.mbps, 0);
    labels.push((invitation ? '↓ ' : '↑ ') + total.toFixed(1).replace('.', ',') + ' Mbps');
  }
  const qualities = peers.map(peer => peer.quality).filter(Boolean);
  if (qualities.length) {
    labels.push('Conexão ' + (qualities.includes('Instável') ? 'instável' : qualities.includes('Boa') ? 'boa' : 'ótima'));
  }
  $('metrics').textContent = labels.join(' · ');
}, 1000);

window.addEventListener('beforeunload', event => {
  if (!session) return;
  event.preventDefault();
  event.returnValue = '';
});
window.addEventListener('pagehide', () => end());
// Abas em segundo plano limitam os temporizadores; ao voltar, bombeia a sinalização imediatamente.
document.addEventListener('visibilitychange', () => { if (!document.hidden) wake(); });

if (invitation) {
  $('title').textContent = 'Assista à transmissão';
  $('description').textContent = 'Entre para ver a tela compartilhada.';
  $('panelTitle').textContent = 'Seu convite';
  $('hostSettings').hidden = true;
  $('start').textContent = 'Entrar na transmissão';
  $('placeholderTitle').textContent = 'O vídeo aparece aqui';
  $('hint').textContent = 'Você pode ativar o som e abrir o vídeo em tela cheia.';
  status('Convite recebido');
}

// Panorama pixelado da sala vazia.
function drawLandscape() {
  const ctx = $('landscape').getContext('2d');
  let seed = 827;
  function random() {
    seed = (seed * 16807) % 2147483647;
    return seed / 2147483647;
  }
  const sky = ctx.createLinearGradient(0, 0, 0, 170);
  ['#151333', '#412479', '#ae5cb9', '#ff9b8d'].forEach((color, i) => sky.addColorStop(i / 3, color));
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, 480, 270);
  for (let i = 0; i < 200; i++) {
    ctx.fillStyle = random() > .75 ? '#fff1de' : '#d6c8ff66';
    ctx.fillRect(Math.floor(random() * 480), Math.floor(random() * 129), 1, 1);
  }
  const glow = ctx.createRadialGradient(240, 115, 38, 240, 115, 115);
  glow.addColorStop(0, '#ffb68980');
  glow.addColorStop(1, '#ff726000');
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, 480, 240);
  for (let y = -42; y <= 42; y++) {
    if (y > 0 && y % 6 < 2) continue;
    const radius = Math.round(Math.sqrt(42 ** 2 - y ** 2));
    ctx.fillStyle = y < -7 ? '#ffdfa2' : '#ffb688';
    ctx.fillRect(240 - radius, 115 + y, radius * 2, 1);
  }
  function mountain(points, color, trees) {
    ctx.fillStyle = color;
    let jitter = 0;
    for (let i = 1; i < points.length; i++) {
      const [x0, y0] = points[i - 1];
      const [x1, y1] = points[i];
      for (let x = x0; x < x1; x++) {
        jitter = jitter * .92 + (random() - .5) * 3;
        const y = Math.round(y0 + (y1 - y0) * (x - x0) / (x1 - x0) + jitter);
        ctx.fillRect(x, y, 1, 270 - y);
        if (trees && random() < .13) {
          const height = Math.floor(random() * trees) + 5;
          for (let row = 0; row < height; row++) {
            const w = Math.floor(row * .19);
            ctx.fillRect(x - w, y - height + row, 2 * w + 1, 1);
          }
        }
      }
    }
  }
  mountain([[0,100],[54,124],[97,107],[155,146],[184,132],[245,165],[305,130],[337,144],[430,87],[480,108]], '#704184', 0);
  mountain([[0,92],[85,148],[134,138],[220,176],[310,152],[360,129],[381,136],[480,100]], '#412668', 0);
  mountain([[0,129],[60,151],[123,160],[185,184],[250,195],[338,159],[395,168],[480,120]], '#291d50', 12);
  mountain([[0,144],[111,193],[217,212],[257,215],[382,192],[480,154]], '#12122b', 31);
}
drawLandscape();

const desktopKey = new URLSearchParams(location.hash.slice(1)).get('app');
let publicUrl;
let networkTimer;
let networkRevision = 0;
function refreshInvite() {
  if (!session?.stream) return;
  // './' preserva o subcaminho do GitHub Pages (/Telinha/); '/' perderia o diretório.
  const link = new URL('./', publicUrl || location.href);
  link.hash = new URLSearchParams({ sala: session.id });
  $('link').value = link.href;
  $('invite').hidden = Boolean(desktopKey && !publicUrl);
}

async function network(action = 'status') {
  clearTimeout(networkTimer);
  const revision = ++networkRevision;
  const toggle = $('internet');
  try {
    const response = await fetch('/desktop', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key: desktopKey, action }), signal: AbortSignal.timeout(5000),
    });
    const info = await response.json();
    if (revision !== networkRevision) return;
    if (publicUrl && !info.running && session?.stream) {
      error('O convite caiu. Ative de novo para receber amigos.');
    }
    publicUrl = info.url;
    if (session?.stream) updateHostStatus(session);
    toggle.checked = Boolean(info.running);
    $('networkStatus').textContent = info.error || (publicUrl
      ? 'Link via Cloudflare. Desativar encerra a transmissão.'
      : info.running ? 'Preparando link pela internet…' : 'Só neste PC. Ative para gerar um link via Cloudflare.');
    refreshInvite();
  } catch {
    $('networkStatus').textContent = 'Conexão com o aplicativo interrompida.';
  } finally {
    if (revision !== networkRevision) return;
    toggle.disabled = false;
    networkTimer = setTimeout(() => network(), toggle.checked && !publicUrl ? 1000 : 10000);
  }
}
let photo = '';
let myCode;
let lastPeople;
const social = $('social');
function actionButton(label, callback) {
  const button = document.createElement('button');
  button.textContent = label;
  button.className = 'subtle';
  button.onclick = async () => {
    button.disabled = true;
    try { await callback(); }
    catch (issue) {
      if (social.open) $('socialError').textContent = issue.message;
      else error(issue.message);
    } finally { button.disabled = false; }
  };
  return button;
}

function personRow(person) {
  const box = document.createElement('div');
  box.className = 'person';
  const row = document.createElement('div');
  row.className = 'row';
  if (person.photo) {
    const image = document.createElement('img');
    image.alt = '';
    image.src = person.photo;
    row.append(image);
  }
  const name = document.createElement('strong');
  name.textContent = person.name;
  const code = document.createElement('small');
  code.textContent = person.code;
  row.append(name, code);
  box.append(row);
  return box;
}

async function contacts(initial = false) {
  const {me,friends} = await cloud.call('contacts');
  if (initial && me) {
    $('nickname').value = me.name;
    photo = me.photo;
    if (photo) $('avatar').src = photo;
    $('avatar').hidden = !photo;
  }
  $('contacts').hidden = !me;
  $('start').disabled = !me;
  myCode = me?.code;
  $('code').textContent = 'Copiar meu código • ' + myCode;
  $('account').hidden = false;
  $('account').textContent = (me?.name || 'Criar perfil') + ' · Amigos' + (friends.some(p=>p.state==='incoming') ? ' ●' : '');
  $('friends').replaceChildren();
  for (const friend of friends) {
    const row = personRow(friend);
    const run = async op => {
      await cloud.call(op,{code:friend.code});
      await contacts();
    };
    if (friend.state === 'incoming') row.append(actionButton('Aceitar',()=>run('accept')));
    if (friend.state === 'outgoing') row.append('Pedido enviado ');
    if (friend.room && !session) row.append(actionButton('Pedir entrada',()=>{
      location.hash = 'sala=' + friend.room;
      location.reload();
    }));
    row.append(actionButton(friend.state === 'incoming' ? 'Recusar' : 'Remover',()=>run('remove')));
    $('friends').append(row);
  }
  if (!me && !social.open) social.showModal();
}

$('dismiss').onclick = () => social.close();
$('account').onclick = () => {
  social.showModal();
  contacts(true).catch(issue=>{ $('socialError').textContent = issue.message; });
};
$('code').onclick = async () => {
  try { await navigator.clipboard.writeText(myCode); $('code').textContent = 'Copiado • ' + myCode; }
  catch { $('socialError').textContent = 'Seu código é ' + myCode; }
};
$('profile').onsubmit = async event => {
  event.preventDefault();
  const submit = event.submitter;
  submit.disabled = true;
  try {
    const name = $('nickname').value.trim();
    if (!name) throw Error('Digite seu nome.');
    const file = $('photo').files[0];
    if (file) {
      if (file.size > 5000000 || !['image/jpeg','image/png','image/webp'].includes(file.type)) throw Error('Escolha uma imagem de até 5 MB.');
      const image = await createImageBitmap(file);
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 112;
      const side = Math.min(image.width,image.height);
      canvas.getContext('2d').drawImage(image,(image.width-side)/2,(image.height-side)/2,side,side,0,0,112,112);
      image.close();
      photo = canvas.toDataURL('image/jpeg',.76);
    }
    await cloud.call('profile',{name,photo});
    $('photo').value = '';
    $('socialError').textContent = '';
    await contacts(true);
    social.close();
  } catch (issue) { $('socialError').textContent = issue.message; }
  finally { submit.disabled = false; }
};
$('addFriend').onsubmit = async event => {
  event.preventDefault();
  try {
    await cloud.call('add',{code:$('friendCode').value.trim()});
    $('friendCode').value = '';
    $('socialError').textContent = '';
    await contacts();
  } catch (issue) { $('socialError').textContent = issue.message; }
};

$('deleteAccount').onclick = async () => {
  if (!confirm('Apagar seu perfil, suas amizades e seus dados? A identidade atual perde o acesso e esta ação não pode ser desfeita.')) return;
  try {
    await cloud.call('delete_account');
    await cloud.signOut();
    location.hash = '';
    location.reload();
  } catch (issue) { $('socialError').textContent = issue.message; }
};

function showPeople(current, people) {
  const snapshot = JSON.stringify(people);
  if (lastPeople === snapshot) return;
  lastPeople = snapshot;
  $('people').hidden = !people.length;
  $('people').replaceChildren();
  for (const person of people) {
    const row = personRow(person);
    const decide = async op => {
      await request(current,op,{generation:person.generation});
      if (op === 'kick') closePeer(current,person.generation);
      error();
      wake();
    };
    if (person.status === 'pending') {
      row.append(actionButton('Aprovar',()=>decide('approve')),actionButton('Recusar',()=>decide('deny')));
    } else row.append(actionButton('Expulsar',()=>decide('kick')));
    $('people').append(row);
  }
}

if (hosted) {
  // Caminho relativo para o registro funcionar sob subcaminho (GitHub Pages).
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {
    error('Instalação indisponível. Você ainda pode usar o navegador.');
  });
  initCloud();
}
if (!hosted && desktopKey && !invitation) {
  $('network').hidden = false;
  $('internet').onchange = event => {
    event.target.disabled = true;
    if (!event.target.checked && session?.stream) {
      end();
      $('hint').textContent = 'Transmissão encerrada ao desligar os convites pela internet.';
    }
    network(event.target.checked ? 'open' : 'close');
  };
  window.addEventListener('pagehide', () => {
    navigator.sendBeacon('/desktop', new Blob([JSON.stringify({ key: desktopKey, action: 'close' })], { type: 'application/json' }));
  });
  network();
}

// Superfície mínima para os testes de navegador (lógica pura da sinalização e da qualidade).
window.__telinha = { applySignals, autoStep, autoSteps, connectionLabel };
