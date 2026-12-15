import { randomBytes, pbkdf2Sync } from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';

if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error('请在交互终端运行');
const silent = new Writable({ write(_chunk, _encoding, done) { done(); } });
const rl = createInterface({ input: process.stdin, output: silent, terminal: true, historySize: 0 });
try {
 process.stdout.write('管理员密码（隐藏输入） ');
 const password = await rl.question('');
 process.stdout.write('\n再次输入 ');
 const confirmation = await rl.question('');
 if (!password || password !== confirmation) throw new Error('密码为空或两次输入不一致');
 const salt = randomBytes(16);
 const iterations = 100000;
 const key = pbkdf2Sync(password, salt, iterations, 32, 'sha256');
 console.log(`\nADMIN_VERIFIER=pbkdf2-sha256$${iterations}$${salt.toString('base64url')}$${key.toString('base64url')}`);
 if (process.argv.includes('--init')) {
  for (const name of ['TOKEN_PEPPER','IDENTITY_KEY']) console.log(`${name}=${randomBytes(32).toString('base64url')}`);
 }
} finally { rl.close(); }
