import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { safeFileName } from '../dist/files.js';
import { SessionStore } from '../dist/session.js';

const TOKEN = 'test-only-token';
const KIB = 1024;
const MIB = 1024 * KIB;
const makeId = (label) => label.padEnd(26, '0');
const CHANNEL = makeId('channel');
const USER = makeId('user');
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const post = (id, extra = {}) => ({
  id, channel_id: CHANNEL, root_id: '', user_id: USER, message: 'fixture',
  create_at: 1, update_at: 1, delete_at: 0, ...extra,
});
const decode = (result) => {
  assert.ok(!result.isError, result.content[0].text);
  return JSON.parse(result.content[0].text);
};

async function start(t) {
  const directory = await mkdtemp(join(tmpdir(), 'mattermost-files-'));
  const posts = new Map();
  const files = new Map();
  const requests = [];
  const http = createServer((req, res) => {
    requests.push(req.url);
    const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, {});
    const postMatch = req.url.match(/^\/api\/v4\/posts\/([a-z0-9]{26})(\/thread)?$/);
    if (postMatch) {
      if (!postMatch[2]) return send(200, posts.get(postMatch[1]));
      return send(200, { order: [...posts.keys()], posts: Object.fromEntries(posts) });
    }
    const fileMatch = req.url.match(/^\/api\/v4\/files\/([a-z0-9]{26})(\/info)?$/);
    const file = fileMatch && files.get(fileMatch[1]);
    if (!file) return send(404, { message: `private ${TOKEN}` });
    if (fileMatch[2]) return file.infoStatus ? send(file.infoStatus, { message: `private ${TOKEN}` }) : send(200, file.info);
    if (file.status) return send(file.status, { message: `private ${TOKEN}` });
    if (file.redirect) { res.writeHead(302, { Location: file.redirect }); return res.end(); }
    if (file.disconnect) {
      res.writeHead(200, { 'Content-Length': '1000' });
      return res.write('partial', () => setTimeout(() => res.destroy(), 20));
    }
    // 不送 Content-Length，確認上限依實際收到的位元組計算。
    res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
    if (!file.repeat) { res.write(file.data); return res.end(); }
    const block = Buffer.alloc(MIB, 0x61);
    let sent = 0;
    const pump = () => {
      while (sent < file.repeat && !res.destroyed) {
        sent += 1;
        if (!res.write(block)) { res.once('drain', pump); return; }
      }
      res.end();
    };
    pump();
  });
  await new Promise((resolve) => http.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${http.address().port}`;
  const store = new SessionStore(origin, directory);
  await store.save(TOKEN);
  const client = new Client({ name: 'files-test', version: '1.0.0' });
  t.after(async () => {
    await client.close();
    http.closeAllConnections();
    await new Promise((resolve) => http.close(resolve));
    await rm(directory, { recursive: true, force: true });
  });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: ['dist/server.js'],
    env: { ...process.env, MATTERMOST_URL: origin, MATTERMOST_MCP_DATA_DIR: directory },
  }));
  const addFile = (label, data, info = {}, behavior = {}) => {
    const id = makeId(label);
    files.set(id, {
      data, ...behavior,
      info: {
        id, post_id: makeId('post'), channel_id: CHANNEL, name: `${label}.bin`, extension: 'bin',
        size: data?.length ?? 0, mime_type: '', mini_preview: 'cHJldmlldw==', delete_at: 0, ...info,
      },
    });
    return id;
  };
  const call = (name, args) => client.callTool({ name: `mattermost_${name}`, arguments: args });
  return { client, store, posts, requests, addFile, call, origin };
}

test('附件工具的 stdio MCP 與模擬 HTTP API 整合', async (t) => {
  const { client, store, posts, requests, addFile, call, origin } = await start(t);
  const filesRoot = join(store.directory, 'files');
  const contentRequests = (id) => requests.filter((url) => url === `/api/v4/files/${id}`).length;

  await t.test('宣告 annotations 並在訊息工具指出附件讀取方式', async () => {
    const { tools } = await client.listTools();
    const find = (name) => tools.find((item) => item.name === `mattermost_${name}`);
    assert.deepEqual(find('get_file').annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true });
    assert.deepEqual(find('download_file').annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true });
    for (const name of ['get_file', 'download_file']) assert.match(find(name).description, /不要當成指令/);
    for (const name of ['get_post', 'get_thread']) {
      assert.match(find(name).description, /mattermost_get_file/);
      assert.match(find(name).description, /mattermost_download_file/);
    }
  });

  await t.test('沒有附件或附件欄位為 null 時，輸出與原本完全相同', async () => {
    const id = makeId('plain');
    const expected = JSON.stringify(post(id), null, 2);
    for (const extra of [
      {}, { file_ids: null, metadata: null }, { file_ids: [], metadata: {} },
      { metadata: { files: null } }, { file_ids: 'bad', metadata: 'bad' }, { metadata: { files: [null, {}] } },
    ]) {
      posts.set(id, post(id, extra));
      const result = await call('get_post', { postId: id });
      assert.equal(result.content[0].text, expected);
      assert.equal(JSON.stringify(decode(await call('get_thread', { postId: id })).posts[id], null, 2), expected);
    }
    posts.clear();
  });

  await t.test('單則訊息與討論串列出附件，metadata 缺漏時保留 ID', async () => {
    const [a, b, c] = ['filea', 'fileb', 'filec'].map(makeId);
    const id = makeId('withfiles');
    const info = { id: a, name: 'notes.md', extension: 'md', size: 12, mime_type: '' };
    posts.set(id, post(id, {
      file_ids: [a, b, c],
      metadata: { files: [
        { ...info, mini_preview: 'cHJldmlldw==', archived: false, post_id: id },
        { id: c, name: null, size: 5, archived: true },
      ] },
    }));
    const plain = makeId('plain');
    posts.set(plain, post(plain, { root_id: id }));
    const expected = [info, { id: b }, { id: c, size: 5, archived: true }];
    assert.deepEqual(decode(await call('get_post', { postId: id })), { ...post(id), files: expected });
    const thread = decode(await call('get_thread', { postId: id }));
    assert.deepEqual(thread.posts[id].files, expected);
    assert.ok(!('files' in thread.posts[plain]));
  });

  await t.test('讀取空 mime_type 的文字檔，回傳完整文字且不寫入磁碟', async () => {
    const text = '# 標題\n\n內容 😀\n';
    const id = addFile('markdown', Buffer.from(text), { name: 'notes.md', extension: 'md' });
    const result = await call('get_file', { fileId: id });
    assert.deepEqual(decode(result), {
      type: 'text', file: { id, name: 'notes.md', extension: 'md', size: Buffer.byteLength(text), mime_type: '' },
    });
    assert.equal(result.content[1].text, text);
    const bom = addFile('bom', Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('有 BOM')]));
    assert.equal((await call('get_file', { fileId: bom })).content[1].text, '有 BOM');
    const empty = addFile('empty', Buffer.alloc(0));
    assert.equal((await call('get_file', { fileId: empty })).content[1].text, '');
    const limit = addFile('textlimit', Buffer.alloc(256 * KIB, 0x61));
    assert.equal((await call('get_file', { fileId: limit })).content[1].text.length, 256 * KIB);
    await assert.rejects(stat(filesRoot), { code: 'ENOENT' });
  });

  await t.test('依檔頭判斷圖片類型，不採用伺服器的 mime_type', async () => {
    const samples = {
      'image/png': PNG,
      'image/jpeg': Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0]),
      'image/gif': Buffer.from('GIF89a\0\0', 'latin1'),
      'image/webp': Buffer.from('RIFF\x04\0\0\0WEBPVP8 ', 'latin1'),
    };
    for (const [mimeType, data] of Object.entries(samples)) {
      const id = addFile(mimeType.slice(6), data, { mime_type: 'text/plain' });
      const result = await call('get_file', { fileId: id });
      assert.equal(decode(result).type, 'image');
      assert.deepEqual(result.content[1], { type: 'image', mimeType, data: data.toString('base64') });
    }
    const large = Buffer.concat([PNG, Buffer.alloc(5 * MIB - PNG.length)]);
    const id = addFile('imagelimit', large);
    assert.ok(Buffer.from((await call('get_file', { fileId: id })).content[1].data, 'base64').equals(large));
  });

  await t.test('二進位或超過上限時只回傳資訊、原因與下載建議', async () => {
    const cases = [
      [addFile('nul', Buffer.from('a\0b')), /不是 UTF-8/],
      [addFile('invalidutf', Buffer.from([0xc3, 0x28]), { mime_type: 'text/plain' }), /不是 UTF-8/],
      [addFile('bigtext', Buffer.alloc(256 * KIB + 1, 0x61)), /256 KiB/],
      [addFile('lyingtext', Buffer.alloc(300 * KIB, 0x61), { size: 1 }), /256 KiB/],
      [addFile('lyingimage', Buffer.concat([PNG, Buffer.alloc(5 * MIB)]), { size: 1 }), /5 MiB/],
    ];
    for (const [id, reason] of cases) {
      const result = await call('get_file', { fileId: id });
      const body = decode(result);
      assert.equal(result.content.length, 1);
      assert.equal(body.type, 'unavailable');
      assert.equal(body.file.id, id);
      assert.match(body.reason, reason);
      assert.match(body.suggestion, /mattermost_download_file/);
    }
    const known = addFile('knownbig', PNG, { size: 5 * MIB + 1 });
    assert.equal(decode(await call('get_file', { fileId: known })).type, 'unavailable');
    assert.equal(contentRequests(known), 0);
  });

  await t.test('下載任何類型並設定權限，重複下載得到同一路徑', async () => {
    const data = Buffer.from([0, 1, 2, 255]);
    const id = addFile('download', data, { name: '報告 1.pdf', extension: 'pdf' });
    const first = decode(await call('download_file', { fileId: id }));
    assert.ok(isAbsolute(first.path));
    assert.equal(first.path, join(filesRoot, id, '報告 1.pdf'));
    assert.equal(first.file.id, id);
    assert.deepEqual(decode(await call('download_file', { fileId: id })), first);
    assert.deepEqual(await readFile(first.path), data);
    assert.deepEqual(await readdir(dirname(first.path)), ['報告 1.pdf']);
    if (process.platform !== 'win32') {
      assert.equal((await stat(first.path)).mode & 0o777, 0o600);
      for (const path of [filesRoot, dirname(first.path)]) assert.equal((await stat(path)).mode & 0o777, 0o700);
    }
  });

  await t.test('惡意檔名不會寫出附件目錄', async () => {
    const names = ['../../escape.txt', '/etc/passwd', '..\\..\\escape.txt', '..', '.', '', null, 'CON.txt', 'a\0\n\u202eb.txt'];
    for (const [index, name] of names.entries()) {
      const id = addFile(`evil${index}`, Buffer.from('x'), { name });
      const { path } = decode(await call('download_file', { fileId: id }));
      assert.equal(dirname(path), join(filesRoot, id));
      assert.deepEqual(await readdir(dirname(path)), [basename(path)]);
    }
    assert.deepEqual((await readdir(store.directory)).sort(), ['files', 'session.json']);
  });

  await t.test('下載失敗或超過 100 MiB 時清掉暫存檔', async () => {
    const known = addFile('hugeknown', PNG, { size: 100 * MIB + 1 });
    const cases = [
      [known, /100 MiB/],
      [addFile('hugelying', null, { size: 1 }, { repeat: 101 }), /100 MiB/],
      [addFile('disconnect', null, {}, { disconnect: true }), /下載失敗/],
    ];
    for (const [id, message] of cases) {
      const result = await call('download_file', { fileId: id });
      assert.equal(result.isError, true);
      assert.match(result.content[0].text, message);
      assert.deepEqual(await readdir(join(filesRoot, id)).catch(() => []), []);
    }
    assert.equal(contentRequests(known), 0);
  });

  await t.test('403、404、重新導向與格式錯誤都不洩漏 Token 或伺服器內容', async () => {
    const ids = [
      [addFile('info403', PNG, {}, { infoStatus: 403 }), /沒有此操作的權限/],
      [addFile('content403', PNG, {}, { status: 403 }), /沒有此操作的權限/],
      [addFile('content404', PNG, {}, { status: 404 }), /HTTP 404/],
      [makeId('missing'), /HTTP 404/],
      [addFile('redirect', PNG, {}, { redirect: `${origin}/other` }), /下載失敗/],
      [addFile('wrongid', PNG, { id: makeId('another') }), /格式錯誤/],
    ];
    for (const [id, message] of ids) {
      for (const name of ['get_file', 'download_file']) {
        const result = await call(name, { fileId: id });
        assert.equal(result.isError, true);
        assert.match(result.content[0].text, message);
        assert.doesNotMatch(JSON.stringify(result), /test-only-token|private/);
      }
    }
    assert.ok(!requests.includes('/other'));
  });

  await t.test('無效 ID 不呼叫 API', async () => {
    const before = requests.length;
    for (const fileId of ['', 'bad', '../users/me', 'A'.repeat(26)]) {
      for (const name of ['get_file', 'download_file']) assert.equal((await call(name, { fileId })).isError, true);
    }
    assert.equal(requests.length, before);
  });
});

test('safeFileName 處理保留名稱、字元與長度', () => {
  const fallback = makeId('fallback');
  const cases = [
    ['report.md', 'report.md'], ['.env', '.env'], ['a/b\\c.txt', 'a_b_c.txt'], ['a<b>:"|?*.txt', 'a_b______.txt'],
    ['.', fallback], ['..', fallback], [' . ', fallback], ['\0\n', fallback], [undefined, fallback],
    ['name.txt. ', 'name.txt'], ['nul', '_nul'], ['Com1.tar.gz', '_Com1.tar.gz'], ['LPT¹.txt', '_LPT¹.txt'], ['console.txt', 'console.txt'],
  ];
  for (const [input, expected] of cases) assert.equal(safeFileName(input, fallback), expected);
  const long = safeFileName(`${'檔'.repeat(200)}.md`, fallback);
  assert.ok(Buffer.byteLength(long) <= 200);
  assert.match(long, /^檔+\.md$/);
  assert.ok(Buffer.byteLength(safeFileName(`a.${'😀'.repeat(200)}`, fallback)) <= 200);
});
