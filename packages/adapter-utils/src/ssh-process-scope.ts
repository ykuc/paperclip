import path from "node:path";
import { randomBytes } from "node:crypto";
import { runSshCommand, shellQuote, type SshConnectionConfig } from "./ssh.js";

/** Host-pinned Linux identity; remote files never grant signal authority. */
export interface SshProcessScope {
  version: 1;
  pid: number;
  startTime: string;
  bootId: string;
  uid: number;
  cwd: string;
  token: string;
  leaseId: string;
  runId: string;
}
export function parseSshProcessScope(value: unknown): SshProcessScope | null {
  const s = value as SshProcessScope | null;
  if (
    !s ||
    s.version !== 1 ||
    !Number.isSafeInteger(s.pid) ||
    s.pid <= 1 ||
    !Number.isSafeInteger(s.uid) ||
    s.uid < 0 ||
    typeof s.startTime !== "string" ||
    !/^\d+$/.test(s.startTime) ||
    typeof s.bootId !== "string" ||
    !s.bootId ||
    typeof s.cwd !== "string" ||
    !s.cwd.startsWith("/") ||
    s.cwd === "/" ||
    s.cwd.includes("\0") ||
    path.posix.normalize(s.cwd) !== s.cwd ||
    !/^[a-f0-9]{64}$/.test(s.token) ||
    typeof s.leaseId !== "string" ||
    !s.leaseId ||
    typeof s.runId !== "string" ||
    !s.runId
  ) return null;
  return s;
}

// Fixed transport implementation. JSON is data, never executable code. Linux
// pidfds pin the objects we signal; /proc boot/start/session identities pin the
// scope. A Linux subreaper also retains daemonized descendants.
export const SSH_PROCESS_SCOPE_PROGRAM = String.raw`import os,sys,json,socket,struct,subprocess,select,signal,time,threading,pwd,ctypes,errno
mode=sys.argv[1]; p=json.loads(sys.argv[2])
def stat(pid):
 try:
  raw=open('/proc/%d/stat'%pid).read(); fields=raw[raw.rfind(')')+2:].split()
  return dict(pid=pid,state=fields[0],ppid=int(fields[1]),sid=int(fields[3]),start=fields[19],uid=os.stat('/proc/%d'%pid).st_uid)
 except OSError as error:
  if error.errno in (errno.ENOENT,errno.ESRCH): return None
  raise
def boot(): return open('/proc/sys/kernel/random/boot_id').read().strip()
def verify():
 if boot()!=p['bootId']: raise RuntimeError('SSH scope boot identity changed')
 s=stat(p['pid'])
 if not s or s['state']=='Z': raise RuntimeError('SSH scope leader missing; termination unknown')
 if s['start']!=p['startTime'] or s['uid']!=p['uid'] or s['sid']!=p['pid']: raise RuntimeError('SSH scope process identity changed')
 if os.readlink('/proc/%d/cwd'%p['pid'])!=p['cwd']: raise RuntimeError('SSH scope workspace changed')
 return s
def members():
 rows=[]
 for name in os.listdir('/proc'):
  if name.isdigit():
   s=stat(int(name))
   if s and s['state']!='Z': rows.append(s)
 owned={p['pid']}
 while True:
  before=len(owned)
  owned.update(s['pid'] for s in rows if s['ppid'] in owned or s['sid']==p['pid'])
  if len(owned)==before: break
 return [s for s in rows if s['pid'] in owned]
sockpath='/tmp/paperclip-ssh-'+p['token']+'.sock'
if mode=='prepare':
 if not hasattr(os,'pidfd_open') or not hasattr(signal,'pidfd_send_signal'): raise RuntimeError('SSH scoped execution requires Linux pidfds')
 rd,wr=os.pipe(); child=os.fork()
 if child:
  os.close(wr); raw=os.read(rd,65536); os.close(rd)
  if not raw: raise RuntimeError('SSH scope preparation failed')
  print(raw.decode(),flush=True); sys.exit(0)
 os.close(rd); os.setsid(); os.chdir(p['cwd'])
 # Adopt daemonized/double-forked descendants even after setsid. Without this
 # kernel lifetime boundary an empty process group cannot prove task stop.
 if ctypes.CDLL(None,use_errno=True).prctl(36,1,0,0,0)!=0: raise RuntimeError('SSH scope subreaper unavailable')
 for fd in (0,1,2):
  dev=os.open('/dev/null',os.O_RDWR); os.dup2(dev,fd); os.close(dev)
 server=socket.socket(socket.AF_UNIX); server.bind(sockpath); os.chmod(sockpath,0o600); server.listen(1); server.settimeout(min(max(float(p.get('launchTimeoutSec',120)),.1),120))
 s=stat(os.getpid()); p.update(version=1,pid=os.getpid(),startTime=s['start'],bootId=boot(),uid=os.getuid())
 sealed=False
 def seal(sig,frame):
  global sealed
  sealed=True
 signal.signal(signal.SIGUSR1,seal)
 os.write(wr,json.dumps(p).encode()); os.close(wr)
 try:
  while True:
   try:
    conn,_=server.accept(); conn.settimeout(30); header=bytearray()
    while not header.endswith(b'\n'):
     chunk=conn.recv(1)
     if not chunk: raise RuntimeError('missing launch')
     header.extend(chunk)
     if len(header)>16*1024*1024: raise RuntimeError('launch too large')
    launch=json.loads(header)
    if sealed or launch['token']!=p['token'] or launch['leaseId']!=p['leaseId'] or launch['runId']!=p['runId']: raise RuntimeError('SSH launch ownership changed')
    conn.settimeout(None); server.settimeout(None)
    env=dict(PATH='/usr/local/bin:/usr/bin:/bin',HOME=pwd.getpwuid(os.getuid()).pw_dir); env.update(launch['env'])
    child=subprocess.Popen(launch['argv'],cwd=p['cwd'],env=env,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
    def feed():
     try: child.stdin.write(launch['stdin'].encode()); child.stdin.close()
     except (BrokenPipeError,OSError): pass
    threading.Thread(target=feed,daemon=True).start()
    streams={child.stdout:1,child.stderr:2}
    while streams:
     ready,_,_=select.select(list(streams),[],[])
     for stream in ready:
      data=os.read(stream.fileno(),65536)
      if not data: del streams[stream]; continue
      conn.sendall(bytes([streams[stream]])+struct.pack('!I',len(data))+data)
    code=child.wait(); data=str(code if code>=0 else 128-code).encode(); conn.sendall(bytes([3])+struct.pack('!I',len(data))+data)
   except socket.timeout:
    if server.gettimeout() is not None: break
   except (OSError,RuntimeError,ValueError): pass
   finally:
    try: conn.close()
    except (NameError,OSError): pass
 finally:
  server.close()
  try: os.unlink(sockpath)
  except FileNotFoundError: pass
 os._exit(0)
if mode=='client':
 verify(); conn=socket.socket(socket.AF_UNIX); conn.connect(sockpath)
 launch=dict(token=p['token'],leaseId=p['leaseId'],runId=p['runId'],argv=p['argv'],env=p['env'],stdin=sys.stdin.read())
 conn.sendall(json.dumps(launch).encode()+b'\n')
 def exact(n):
  data=b''
  while len(data)<n:
   part=conn.recv(n-len(data))
   if not part: raise RuntimeError('SSH scoped provider channel lost')
   data+=part
  return data
 while True:
  frame=exact(5); data=exact(struct.unpack('!I',frame[1:])[0])
  if frame[0]==3: sys.exit(int(data))
  os.write(1 if frame[0]==1 else 2,data)
if mode in ('stop','drain','dispose'):
 # Only disposal follows a durable sealed stop receipt. Missing leaders are
 # then an idempotent cleanup result; stop/drain still require a live witness.
 if mode=='dispose':
  if boot()!=p['bootId']: raise RuntimeError('SSH scope boot identity changed')
  observed=stat(p['pid'])
  if observed and (observed['start']!=p['startTime'] or observed['uid']!=p['uid'] or observed['sid']!=p['pid']): raise RuntimeError('SSH scope process identity changed')
  if not observed or observed['state']=='Z':
   try: os.unlink(sockpath)
   except FileNotFoundError: pass
   print('stopped'); sys.exit(0)
 verify(); handles={}
 def capture(freeze=False):
  verify()
  for s in members():
   if s['uid']!=p['uid'] or int(s['start'])<int(p['startTime']): raise RuntimeError('SSH scope member identity changed')
   if s['pid'] not in handles:
    try:
     fd=os.pidfd_open(s['pid']); current=stat(s['pid'])
     if not current or current['start']!=s['start']: os.close(fd); continue
     handles[s['pid']]=fd
    except ProcessLookupError: continue
   if freeze:
    try: signal.pidfd_send_signal(handles[s['pid']],signal.SIGSTOP)
    except ProcessLookupError: pass
 capture()
 leader=handles[p['pid']]
 if mode=='dispose':
  if len(handles)!=1: raise RuntimeError('SSH scope still has descendants')
  try: os.unlink(sockpath)
  except FileNotFoundError: pass
  signal.pidfd_send_signal(leader,signal.SIGKILL)
  if not select.select([leader],[],[],5)[0]: raise RuntimeError('SSH scope disposal unconfirmed')
  print('stopped'); sys.exit(0)
 # Seal before final cleanup; the leader remains a retryable in-memory stop
 # witness until the host persists its receipt and disposes it. No PID file.
 if mode=='stop': signal.pidfd_send_signal(leader,signal.SIGUSR1)
 for pid,fd in handles.items():
  if pid!=p['pid']:
   try: signal.pidfd_send_signal(fd,signal.SIGTERM)
   except ProcessLookupError: pass
 if len(handles)>1: time.sleep(min(max(float(p.get('graceSec',1)),0),5))
 try:
  capture(True)
  for attempt in range(32):
   previous=set(handles); capture(True)
   if previous==set(handles): break
  else: raise RuntimeError('SSH scope could not quiesce')
  for pid,fd in handles.items():
   if pid!=p['pid']:
    try: signal.pidfd_send_signal(fd,signal.SIGKILL)
    except ProcessLookupError: pass
  deadline=time.monotonic()+5
  while len(members())>1:
   if time.monotonic()>deadline: raise RuntimeError('SSH scope stop unconfirmed')
   time.sleep(.02)
 finally:
  if mode=='drain': signal.pidfd_send_signal(leader,signal.SIGCONT)
  for fd in handles.values(): os.close(fd)
 print('stopped')
`;

function scopeCommand(mode: string, payload: unknown) {
  return `/usr/bin/env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/nonexistent /usr/bin/python3 -I -c ${shellQuote(SSH_PROCESS_SCOPE_PROGRAM)} ${shellQuote(mode)} ${shellQuote(JSON.stringify(payload))}`;
}
export async function prepareSshProcessScope(config: SshConnectionConfig, input: { cwd: string; leaseId: string; runId: string }, launchTimeoutSec = 120): Promise<SshProcessScope> {
  const result = await runSshCommand(config, scopeCommand("prepare", { ...input, launchTimeoutSec, token: randomBytes(32).toString("hex") }), { sourceProfiles: false })
    .catch(error => { throw new Error("SSH process scope preparation failed.", { cause: error }); });
  const scope = parseSshProcessScope(JSON.parse(result.stdout));
  if (!scope || scope.cwd !== input.cwd || scope.leaseId !== input.leaseId || scope.runId !== input.runId) throw new Error("Invalid SSH process scope preparation.");
  return scope;
}
export function sshProcessScopeInvocation(scope: SshProcessScope, command: string, args: string[], env: Record<string, string>) {
  const profiles = [
    'if [ -f /etc/profile ]; then . /etc/profile >/dev/null 2>&1 || true; fi',
    'if [ -f "$HOME/.profile" ]; then . "$HOME/.profile" >/dev/null 2>&1 || true; fi',
    'if [ -f "$HOME/.bash_profile" ]; then . "$HOME/.bash_profile" >/dev/null 2>&1 || true; elif [ -f "$HOME/.bashrc" ]; then . "$HOME/.bashrc" >/dev/null 2>&1 || true; fi',
  ];
  for (const key of Object.keys(env)) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) throw new Error("Invalid SSH environment key.");
  const script = [...profiles, `exec env ${Object.entries(env).map(([k,v]) => `${k}=${shellQuote(v)}`).join(" ")} ${[command,...args].map(shellQuote).join(" ")}`].join("; ");
  return { command: "/usr/bin/env", args: ["-i", "PATH=/usr/local/bin:/usr/bin:/bin", "HOME=/nonexistent", "/usr/bin/python3", "-I", "-c", SSH_PROCESS_SCOPE_PROGRAM, "client", JSON.stringify({ ...scope, argv: ["/bin/sh", "-c", script], env })] };
}
export async function stopSshProcessScope(config: SshConnectionConfig, scope: SshProcessScope, graceSec = 1, mode: "stop" | "drain" | "dispose" = "stop"): Promise<void> {
  const result = await runSshCommand(config, scopeCommand(mode, { ...scope, graceSec }), { sourceProfiles: false, timeoutMs: 15_000 })
    .catch(error => { throw new Error(`SSH process scope ${mode} failed: ${error instanceof Error ? error.message : "transport failure"}`, { cause: error }); });
  if (result.stdout.trim() !== "stopped") throw new Error("SSH process scope stop unconfirmed.");
}
