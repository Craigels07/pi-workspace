// Starts a separate headless Edge on Windows with fake media and a temporary profile,
// and talks to it over its debugging port (through PowerShell, because WSL cannot reach it).
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { EDGE } from '../../../voice/edge.ts';
import { createInterface } from 'node:readline';

const RELAY = `
$ProgressPreference = 'SilentlyContinue'
$ws = New-Object System.Net.WebSockets.ClientWebSocket
$none = [Threading.CancellationToken]::None
$ws.ConnectAsync([Uri]$env:CDP_URL, $none).Wait()
$in = New-Object IO.StreamReader([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)
$out = New-Object IO.StreamWriter([Console]::OpenStandardOutput(), (New-Object Text.UTF8Encoding $false))
$buffer = New-Object byte[] 65536
$segment = New-Object 'ArraySegment[byte]' -ArgumentList @(,$buffer)
$read = $in.ReadLineAsync()
$receive = $ws.ReceiveAsync($segment, $none)
while ($ws.State -eq 'Open') {
  $which = [Threading.Tasks.Task]::WaitAny(@($read, $receive))
  if ($which -eq 0) {
    if ($read.Result -eq $null) { break }
    $bytes = [Text.Encoding]::UTF8.GetBytes($read.Result)
    $ws.SendAsync((New-Object 'ArraySegment[byte]' -ArgumentList @(,$bytes)), 'Text', $true, $none).Wait()
    $read = $in.ReadLineAsync()
  } else {
    if ($receive.IsFaulted) { break }
    $r = $receive.Result
    $out.Write([Text.Encoding]::UTF8.GetString($buffer, 0, $r.Count))
    if ($r.EndOfMessage) { $out.Write([char]10); $out.Flush() }
    $receive = $ws.ReceiveAsync($segment, $none)
  }
}`;

export async function startEdge() {
  const temp = execFileSync('/mnt/c/Windows/System32/cmd.exe', ['/c', 'echo %TEMP%'], { cwd: '/mnt/c', encoding: 'utf8' }).trim();
  const profile = `${temp}\\pi-workspace-voice-test-${process.pid}`;
  const profileWsl = profile.replace(/^C:/i, '/mnt/c').replaceAll('\\', '/');
  const edge = spawn(EDGE!, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--disable-sync', '--mute-audio',
    '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--window-size=900,1000', 'about:blank',
  ], { cwd: '/mnt/c', stdio: 'ignore' });
  const portFile = `${profileWsl}/DevToolsActivePort`;
  for (let i = 0; i < 100 && !existsSync(portFile); i++) await new Promise((r) => setTimeout(r, 200));
  const [port, path] = readFileSync(portFile, 'utf8').trim().split('\n');
  const relay = spawn('/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe', ['-NoProfile', '-EncodedCommand', Buffer.from(RELAY.replace('$env:CDP_URL', `'ws://127.0.0.1:${port}${path}'`), 'utf16le').toString('base64')], { cwd: '/mnt/c', stdio: ['pipe', 'pipe', 'inherit'] });
  let id = 0;
  const waiting = new Map<number, any>();
  createInterface({ input: relay.stdout }).on('line', (line) => {
    const message = JSON.parse(line);
    const job = waiting.get(message.id);
    if (!job) return;
    waiting.delete(message.id);
    message.error ? job.reject(new Error(message.error.message)) : job.resolve(message.result);
  });
  const send = (method: string, params: object = {}, sessionId?: string) => new Promise<any>((resolve, reject) => {
    waiting.set(++id, { resolve, reject });
    relay.stdin.write(JSON.stringify({ id, method, params, sessionId }) + '\n');
  });
  return {
    send,
    async open(url: string, before = '') {
      const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
      const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
      await send('Page.enable', {}, sessionId);
      if (before) await send('Page.addScriptToEvaluateOnNewDocument', { source: before }, sessionId);
      await send('Page.navigate', { url }, sessionId);
      await new Promise((r) => setTimeout(r, 1000));
      return {
        targetId,
        send: (method: string, params?: object) => send(method, params, sessionId),
        async run(expression: string): Promise<any> {
          const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true, userGesture: true }, sessionId);
          if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
          return r.result.value;
        },
      };
    },
    async close() {
      await Promise.race([send('Browser.close').catch(() => {}), new Promise((r) => setTimeout(r, 5000))]);
      relay.stdin.end();
      await Promise.race([new Promise<any>((r) => (edge.exitCode !== null ? r() : edge.once('exit', r))), new Promise((r) => setTimeout(r, 5000))]);
      relay.kill();
      for (let i = 0; i < 20; i++) {
        try { rmSync(profileWsl, { recursive: true, force: true }); return; } catch { await new Promise((r) => setTimeout(r, 300)); }
      }
      console.error(`Could not remove ${profileWsl}`);
    },
  };
}
