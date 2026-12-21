const $ = id => document.getElementById(id);
const profiles = {
  smooth: [1920, 1080, 60, 12_000_000, 'motion'],
  light: [1280, 720, 60, 6_000_000, 'motion'],
  text: [1920, 1080, 30, 8_000_000, 'detail'],
  basic: [1280, 720, 30, 4_000_000, 'motion'],
};
const invitation = new URLSearchParams(location.hash.slice(1)).get('sala');
const video = $('video');
let session;
let busy = false;

function status(message, live = false) {
  $('status').textContent = message;
  $('status').classList.toggle('live', live);
}

function error(message = '') {
  $('error').hidden = !message;
  $('error').textContent = message;
}

async function api(path, data = {}, keepalive = false) {
  const response = await fetch('/api/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data), keepalive, signal: AbortSignal.timeout(8000),
  });
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status });
  return result;
}

function request(current, path, data, keepalive) {
  const { id, key, generation } = current;
  return api(path, { id, key, generation, ...data }, keepalive);
}

function showVideo(stream) {
  video.srcObject = stream;
  video.muted = true;
  video.hidden = !stream;
  $('placeholder').hidden = !!stream;
  $('stageBar').hidden = !stream;
  $('sound').hidden = !invitation || !stream?.getAudioTracks().length;
  $('sound').textContent = 'Ativar som';
  $('metrics').textContent = '';
  if (stream) video.play().catch(() => {});
}

function closePeer(current, generation) {
  const connection = current.peers.get(generation);
  current.peers.delete(generation);
  connection?.pc.close();
  if (!current.stream) showVideo(null);
}

function updateHostStatus(current) {
  const peers = [...current.peers.values()];
  const live = peers.filter(({ pc }) => pc.connectionState === 'connected').length;
  $('viewers').textContent = live + ' de 4 assistindo';
  if (live) status('Transmitindo ao vivo', true);
  else if (peers.some(({ pc }) => ['new', 'connecting'].includes(pc.connectionState))) status('Conectando os PCs…');
  else if (peers.length) status('Aguardando reconexão');
  else status('Aguardando alguém entrar');
}

function end(message = '') {
  const current = session;
  if (!current) return;
  session = null;
  clearTimeout(current.timer);
  for (const generation of current.peers.keys()) closePeer(current, generation);
  $('viewers').hidden = true;
  current.stream?.getTracks().forEach(track => track.stop());
  void request(current, 'leave', {}, true).catch(() => {});
  showVideo(null);
  $('invite').hidden = true;
  $('stop').hidden = true;
  $('start').hidden = false;
  $('quality').disabled = false;
  $('audio').disabled = false;
  status(invitation ? 'Fora da transmissão' : 'Pronto para transmitir');
  error(message);
}

function peerError(current, connection, issue) {
  if (session !== current || current.peers.get(connection.generation) !== connection || issue.status === 409) return;
  error(issue.message || 'Falha na comunicação entre os PCs.');
}

async function connect(current, generation) {
  const pc = new RTCPeerConnection({ iceServers: current.iceServers });
  const connection = { pc, generation, offset: 0, queuedIce: [], sending: Promise.resolve() };
  current.peers.set(generation, connection);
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
    if (current.stream) {
      updateHostStatus(current);
      return;
    }
    if (state === 'connected') {
      status('Assistindo ao vivo', true);
      error();
    }
    if (state === 'disconnected') status('Conexão interrompida');
    if (state === 'failed') end('Não foi possível conectar os PCs. Tente entrar novamente.');
  };
  const remote = new MediaStream();
  pc.ontrack = ({ track }) => {
    remote.addTrack(track);
    if (remote.getVideoTracks().length) {
      if (video.srcObject !== remote) showVideo(remote);
      else $('sound').hidden = !remote.getAudioTracks().length;
    }
  };
  if (current.stream) updateHostStatus(current);
  else status('Conectando os PCs…');
  if (current.stream) {
    const [, , fps, maxBitrate, hint] = current.profile;
    for (const track of current.stream.getTracks()) {
      const sender = pc.addTrack(track, current.stream);
      if (track.kind !== 'video') continue;
      const params = sender.getParameters();
      params.encodings ??= [{}];
      if (!params.encodings.length) params.encodings.push({});
      params.encodings[0].maxBitrate = maxBitrate;
      params.encodings[0].maxFramerate = fps;
      params.degradationPreference = hint === 'motion' ? 'maintain-framerate' : 'maintain-resolution';
      await sender.setParameters(params).catch(() => {});
    }
    await pc.setLocalDescription(await pc.createOffer());
    await send('offer', pc.localDescription.toJSON());
  }
  return connection;
}

async function acceptSignal(connection, { type, data }) {
  const { pc, queuedIce, send } = connection;
  if (type === 'ice') {
    if (!pc.remoteDescription) queuedIce.push(data);
    else await pc.addIceCandidate(data);
    return;
  }
  await pc.setRemoteDescription(data);
  for (const candidate of queuedIce.splice(0)) await pc.addIceCandidate(candidate);
  if (type === 'offer') {
    await pc.setLocalDescription(await pc.createAnswer());
    await send('answer', pc.localDescription.toJSON());
  }
}

async function poll(current) {
  if (session !== current) return;
  try {
    const offsets = Object.fromEntries([...current.peers].map(([generation, peer]) => [generation, peer.offset]));
    const { peers } = await request(current, 'state', { offsets });
    if (session !== current) return;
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
      for (const signal of signals) {
        try {
          await acceptSignal(connection, signal);
        } catch (issue) {
          peerError(current, connection, issue);
        }
        connection.offset++;
        if (session !== current) return;
      }
    }));
    if (session === current && current.stream) updateHostStatus(current);
  } catch (issue) {
    if (session !== current) return;
    if (issue.status === 404) return end(issue.message);
    if (issue.status !== 409) error(issue.message);
  }
  if (session === current) current.timer = setTimeout(() => poll(current), [...current.peers.values()].some(peer => peer.pc.connectionState !== 'connected') ? 200 : 550);
}

$('start').onclick = async () => {
  if (busy || session) return;
  busy = $('start').disabled = true;
  error();
  let stream;
  try {
    if (invitation) {
      const joined = await api('join', { id: invitation });
      session = { ...joined, id: invitation, peers: new Map() };
      $('stop').textContent = 'Sair';
    } else {
      if (!navigator.mediaDevices?.getDisplayMedia) throw new Error('Abra o app em HTTPS ou em localhost usando Chrome ou Edge.');
      const profile = profiles[$('quality').value];
      const [width, height, fps, , hint] = profile;
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: { width: { max: width }, height: { max: height }, frameRate: { ideal: fps, max: fps } },
        audio: $('audio').checked,
        systemAudio: $('audio').checked ? 'include' : 'exclude',
      });
      const track = stream.getVideoTracks()[0];
      track.contentHint = hint;
      const created = await api('create');
      session = { ...created, stream, profile, peers: new Map() };
      track.addEventListener('ended', () => end(), { once: true });
      if (track.readyState === 'ended') return end('O compartilhamento foi interrompido.');
      refreshInvite();
      $('viewers').hidden = false;
      updateHostStatus(session);
      $('hint').textContent = stream.getAudioTracks().length
        ? 'O áudio da fonte selecionada está incluído.'
        : 'Esta transmissão está sem áudio da tela.';
      $('quality').disabled = true;
      $('audio').disabled = true;
      showVideo(stream);
      status('Aguardando alguém entrar');
    }
    $('start').hidden = true;
    $('stop').hidden = false;
    void poll(session);
  } catch (issue) {
    stream?.getTracks().forEach(track => track.stop());
    error(issue.name === 'NotAllowedError' ? 'Compartilhamento cancelado. Escolha a tela ou janela para começar.' : issue.message);
  } finally {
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
  const change = document.fullscreenElement ? document.exitFullscreen() : stage.requestFullscreen();
  change.catch(() => error('O navegador não conseguiu abrir a tela cheia.'));
};

setInterval(async () => {
  const current = session;
  const pc = current && [...current.peers.values()].find(peer => peer.pc.connectionState === 'connected')?.pc;
  if (!current || video.hidden) return;
  const track = current.stream?.getVideoTracks()[0];
  let width = video.videoWidth;
  let height = video.videoHeight;
  let fps = track?.getSettings().frameRate;
  if (pc?.connectionState === 'connected') {
    try {
      const reports = await pc.getStats();
      for (const report of reports.values()) {
        const direction = invitation ? 'inbound-rtp' : 'outbound-rtp';
        if (report.type === direction && report.kind === 'video' && report.frameWidth) {
          ({ frameWidth: width, frameHeight: height, framesPerSecond: fps } = report);
        }
      }
    } catch {
      return;
    }
  }
  if (session === current && width && height) {
    $('metrics').textContent = width + ' × ' + height + (fps ? ' · ' + Math.round(fps) + ' FPS' : '');
  }
}, 1000);

window.addEventListener('pagehide', () => end());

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
  const link = new URL('/', publicUrl || location.href);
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
    publicUrl = info.url;
    toggle.checked = Boolean(info.running);
    $('networkStatus').textContent = info.error || (publicUrl
      ? 'Convite online disponível via Cloudflare.'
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
if (desktopKey && !invitation) {
  $('network').hidden = false;
  $('internet').onchange = event => {
    event.target.disabled = true;
    network(event.target.checked ? 'open' : 'close');
  };
  window.addEventListener('pagehide', () => {
    navigator.sendBeacon('/desktop', new Blob([JSON.stringify({ key: desktopKey, action: 'close' })], { type: 'application/json' }));
  });
  network();
}



