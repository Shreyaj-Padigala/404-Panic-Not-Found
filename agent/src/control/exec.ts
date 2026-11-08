// Runs a command inside a container and returns stdout, stderr and the exit code.
import type Docker from 'dockerode';

export type ExecResult = { exitCode: number; stdout: string; stderr: string };

export async function execIn(container: Docker.Container, cmd: string[], timeoutMs = 15_000): Promise<ExecResult> {
  const exec = await container.exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true });
  const stream = await exec.start({ hijack: true, stdin: false });
  const raw = await new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    const timer = setTimeout(() => reject(new Error(`exec timed out: ${cmd.join(' ')}`)), timeoutMs);
    stream.on('data', (d: Buffer) => chunks.push(d));
    stream.on('end', () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    });
    stream.on('error', (e: Error) => {
      clearTimeout(timer);
      reject(e);
    });
  });
  // Demultiplex Docker's 8-byte framed stdout/stderr stream.
  let stdout = '';
  let stderr = '';
  let i = 0;
  while (i + 8 <= raw.length && (raw[i] === 1 || raw[i] === 2) && raw[i + 1] === 0) {
    const len = raw.readUInt32BE(i + 4);
    const text = raw.subarray(i + 8, i + 8 + len).toString('utf8');
    if (raw[i] === 1) stdout += text;
    else stderr += text;
    i += 8 + len;
  }
  if (i === 0) stdout = raw.toString('utf8');
  const info = await exec.inspect();
  return { exitCode: info.ExitCode ?? -1, stdout, stderr };
}
