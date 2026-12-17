// Helpers for mx-tests/run.mjs: results, containers, a stand-in for the mail service, sample PDFs,
// one-time codes, picture comparison and memory readings.
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------------------------------- results

export const results = [];

export const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok), detail: String(detail) });
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail === '' ? '' : `  (${detail})`}`);

  return Boolean(ok);
};

export const step = (name) => console.log(`\n== ${name}`);

/** Polls until `read` returns something truthy, or throws with `what` after the timeout. */
export const until = async (what, read, { timeout = 60_000, every = 500 } = {}) => {
  const end = Date.now() + timeout;
  let lastError = null;

  while (Date.now() < end) {
    try {
      const value = await read();

      if (value) {
        return value;
      }

      lastError = null;
    } catch (error) {
      lastError = error;
    }

    await sleep(every);
  }

  throw new Error(`Timed out waiting for ${what}${lastError ? `: ${lastError.message}` : ''}`);
};

// ------------------------------------------------------------------------------------- containers

export const run = (command, args, options = {}) =>
  execFileSync(command, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...options });

export class Copy {
  logCount = 0;

  constructor({ composeFile, work, out }) {
    this.composeFile = composeFile;
    this.settings = { TEST_WORK: work };
    this.out = out;
  }

  /** Keeps the app's log so far; a replaced container takes its log with it. */
  keepLog() {
    try {
      const log = this.logs('app');

      if (log) {
        this.logCount++;
        fs.writeFileSync(path.join(this.out, `app-${String(this.logCount).padStart(2, '0')}.log`), log);
      }
    } catch {
      // Nothing was started yet.
    }
  }

  compose(...args) {
    return run('docker', ['compose', '-f', this.composeFile, ...args], {
      env: { ...process.env, ...this.settings },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  }

  /** Starts or changes the copy with the given settings and waits until the app answers. */
  async up(settings = {}, services = []) {
    if (Object.keys(settings).length > 0) {
      this.keepLog();
    }

    Object.assign(this.settings, settings);
    this.compose('up', '-d', ...services);
    await until('the app to answer its health page', async () => (await fetch(`${this.direct}/api/health`)).ok, {
      timeout: 240_000,
      every: 1000,
    });
  }

  direct = 'http://127.0.0.1:3311';

  id(service) {
    return this.compose('ps', '-q', service).trim();
  }

  inspect(service, format) {
    return run('docker', ['inspect', '--format', format, this.id(service)]).trim();
  }

  exec(service, ...args) {
    return this.compose('exec', '-T', service, ...args).trim();
  }

  sql(query) {
    return this.exec('database', 'psql', '-v', 'ON_ERROR_STOP=1', '-U', 'documenso', '-d', 'documenso', '-tAc', query);
  }

  logs(service) {
    return this.compose('logs', '--no-color', service);
  }
}

// ----------------------------------------------------------------------------------- mail stand-in

/** Answers like the Resend API and keeps every mail it is handed. */
export class Mailbox {
  mails = [];

  async listen(port) {
    this.server = http.createServer((request, response) => {
      const chunks = [];

      request.on('data', (chunk) => chunks.push(chunk));
      request.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');

        this.mails.push({ ...body, to: [body.to].flat(), at: Date.now() });
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ id: crypto.randomUUID() }));
      });
    });

    await new Promise((resolve) => this.server.listen(port, '0.0.0.0', resolve));
  }

  close() {
    this.server.close();
  }

  since(time) {
    return this.mails.filter((mail) => mail.at >= time);
  }

  async wait(what, { to, subject, since = 0, timeout = 90_000 }) {
    return await until(
      `the mail "${what}"`,
      () =>
        this.since(since).find(
          (mail) =>
            (!to || mail.to.includes(to)) &&
            (subject instanceof RegExp ? subject.test(mail.subject) : mail.subject === subject),
        ),
      { timeout },
    );
  }
}

export const attachmentBytes = (attachment) =>
  typeof attachment.content === 'string'
    ? Buffer.from(attachment.content, 'base64')
    : Buffer.from(attachment.content.data);

// ------------------------------------------------------------------------------------ sample PDFs

/** Builds a plain A4 PDF. With `pictureMegabytes` each page carries random pixels, so it cannot shrink. */
export const makePdf = ({ title, pages = 2, pictureMegabytes = 0 }) => {
  const objects = [];
  const add = (body) => objects.push(Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1'));
  const stream = (dictionary, data) =>
    Buffer.concat([
      Buffer.from(`<< ${dictionary} /Length ${data.length} >>\nstream\n`, 'latin1'),
      data,
      Buffer.from('\nendstream', 'latin1'),
    ]);
  const perPage = pictureMegabytes > 0 ? 3 : 2;
  const pageObject = (index) => 4 + index * perPage;

  add('<< /Type /Catalog /Pages 2 0 R >>');
  add(
    `<< /Type /Pages /Count ${pages} /Kids [${Array.from({ length: pages }, (_, i) => `${pageObject(i)} 0 R`).join(' ')}] >>`,
  );
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  for (let index = 0; index < pages; index++) {
    const picture = pictureMegabytes > 0 ? ` /XObject << /Picture ${pageObject(index) + 2} 0 R >>` : '';
    const lines = [
      `BT /F1 18 Tf 60 770 Td (${title}) Tj ET`,
      ...Array.from(
        { length: pictureMegabytes > 0 ? 6 : 24 },
        (_, line) =>
          `BT /F1 10 Tf 60 ${735 - line * 18} Td (Page ${index + 1}, clause ${line + 1}: this is an invented sentence in an invented agreement.) Tj ET`,
      ),
      ...(pictureMegabytes > 0 ? ['q 300 0 0 300 60 260 cm /Picture Do Q'] : []),
      'BT /F1 10 Tf 60 150 Td (Signed for the first party) Tj ET',
      'BT /F1 10 Tf 330 150 Td (Signed for the second party) Tj ET',
    ];

    add(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >>${picture} >> /Contents ${pageObject(index) + 1} 0 R >>`,
    );
    add(stream('', Buffer.from(lines.join('\n'), 'latin1')));

    if (pictureMegabytes > 0) {
      const side = Math.floor(Math.sqrt((pictureMegabytes * 1024 * 1024) / 3));

      add(
        stream(
          `/Type /XObject /Subtype /Image /Width ${side} /Height ${side} /ColorSpace /DeviceRGB /BitsPerComponent 8`,
          crypto.randomBytes(side * side * 3),
        ),
      );
    }
  }

  return assemble(objects);
};

/** A PDF whose pages are each one scanned picture, like an agreement from an office scanner. */
export const makeScan = ({ jpeg, width, height, pages }) => {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Count ${pages} /Kids [${Array.from({ length: pages }, (_, i) => `${3 + i * 3} 0 R`).join(' ')}] >>`,
  ].map((body) => Buffer.from(body, 'latin1'));

  for (let index = 0; index < pages; index++) {
    const content = 'q 595 0 0 842 0 0 cm /Picture Do Q';

    objects.push(
      Buffer.from(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /XObject << /Picture ${5 + index * 3} 0 R >> >> /Contents ${4 + index * 3} 0 R >>`,
        'latin1',
      ),
      Buffer.from(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`, 'latin1'),
      Buffer.concat([
        Buffer.from(
          `<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /DCTDecode /Length ${jpeg.length} >>\nstream\n`,
          'latin1',
        ),
        jpeg,
        Buffer.from('\nendstream', 'latin1'),
      ]),
    );
  }

  return assemble(objects);
};

/** One A4 page as a colour scan at 300 dpi: text on paper with the grain a scanner leaves. */
export const scannedPage = async (page) => {
  const width = 2480;
  const height = 3508;
  const data = await page.evaluate(
    async ({ width, height }) => {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;

      const context = canvas.getContext('2d');
      context.fillStyle = '#f7f5f0';
      context.fillRect(0, 0, width, height);
      context.fillStyle = '#222';
      context.font = '44px serif';

      for (let line = 0; line < 42; line++) {
        context.fillText(`Line ${line + 1}: an invented sentence on an invented, scanned page.`, 240, 300 + line * 70);
      }

      const image = context.getImageData(0, 0, width, height);

      for (let i = 0; i < image.data.length; i += 4) {
        const grain = (Math.random() - 0.5) * 24;

        image.data[i] += grain;
        image.data[i + 1] += grain;
        image.data[i + 2] += grain;
      }

      context.putImageData(image, 0, 0);

      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.8));
      const bytes = new Uint8Array(await blob.arrayBuffer());
      let text = '';

      for (let i = 0; i < bytes.length; i += 32768) {
        text += String.fromCharCode(...bytes.subarray(i, i + 32768));
      }

      return btoa(text);
    },
    { width, height },
  );

  return { jpeg: Buffer.from(data, 'base64'), width, height };
};

/** Numbers the objects and adds the table a PDF ends with. */
const assemble = (objects) => {
  const parts = [Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  const offsets = [];
  let position = parts[0].length;

  objects.forEach((body, index) => {
    const part = Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), body, Buffer.from('\nendobj\n')]);

    offsets.push(position);
    parts.push(part);
    position += part.length;
  });

  const table = offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');

  parts.push(
    Buffer.from(
      `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${table}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${position}\n%%EOF\n`,
    ),
  );

  return Buffer.concat(parts);
};

/** Draws a PDF's pages to PNG files and returns their paths in order. */
export const drawPdf = (file, prefix, dpi = 110) => {
  run('pdftoppm', ['-r', String(dpi), '-png', file, prefix]);

  const folder = path.dirname(prefix);

  return fs
    .readdirSync(folder)
    .filter((name) => name.startsWith(`${path.basename(prefix)}-`) && name.endsWith('.png'))
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
    .map((name) => path.join(folder, name));
};

// --------------------------------------------------------------------------------- one-time codes

/** The six-digit code an authenticator app shows for a secret, waiting if the current one is about to end. */
export const oneTimeCode = async (secret) => {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const bits = [...secret.replace(/=+$/, '')].map((c) => alphabet.indexOf(c).toString(2).padStart(5, '0')).join('');
  const key = Buffer.from((bits.match(/.{8}/g) ?? []).map((byte) => Number.parseInt(byte, 2)));

  if (Date.now() % 30_000 > 20_000) {
    await sleep(30_000 - (Date.now() % 30_000) + 500);
  }

  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));

  const digest = crypto.createHmac('sha1', key).update(counter).digest();
  const offset = digest[digest.length - 1] & 15;

  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, '0');
};

// ----------------------------------------------------------------------------- picture comparison

/**
 * Compares two PNG files pixel by pixel in an empty browser page. `inside` lists rectangles in percent
 * of the picture; the answer counts the changed pixels in each of them and outside all of them.
 */
export const comparePictures = async (page, fileA, fileB, inside = []) =>
  await page.evaluate(
    async ({ a, b, inside }) => {
      const load = async (data) => {
        const image = new Image();
        image.src = `data:image/png;base64,${data}`;
        await image.decode();

        const canvas = document.createElement('canvas');
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;

        const context = canvas.getContext('2d', { willReadFrequently: true });
        context.drawImage(image, 0, 0);

        return context.getImageData(0, 0, canvas.width, canvas.height);
      };

      const [one, two] = [await load(a), await load(b)];

      if (one.width !== two.width || one.height !== two.height) {
        return { sameSize: false, sizes: `${one.width}x${one.height} and ${two.width}x${two.height}` };
      }

      const { width, height } = one;
      const boxes = inside.map((box) => ({
        left: Math.floor((box.positionX / 100) * width) - 2,
        top: Math.floor((box.positionY / 100) * height) - 2,
        right: Math.ceil(((box.positionX + box.width) / 100) * width) + 2,
        bottom: Math.ceil(((box.positionY + box.height) / 100) * height) + 2,
      }));
      const within = boxes.map(() => 0);
      const area = { left: width, top: height, right: 0, bottom: 0 };
      let changed = 0;
      let outside = 0;

      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const i = (y * width + x) * 4;
          const difference = Math.max(
            Math.abs(one.data[i] - two.data[i]),
            Math.abs(one.data[i + 1] - two.data[i + 1]),
            Math.abs(one.data[i + 2] - two.data[i + 2]),
          );

          if (difference <= 24) {
            continue;
          }

          changed++;
          area.left = Math.min(area.left, x);
          area.top = Math.min(area.top, y);
          area.right = Math.max(area.right, x);
          area.bottom = Math.max(area.bottom, y);

          const at = boxes.findIndex((box) => x >= box.left && x <= box.right && y >= box.top && y <= box.bottom);

          if (at === -1) {
            outside++;
          } else {
            within[at]++;
          }
        }
      }

      return {
        sameSize: true,
        changed,
        outside,
        within,
        percent: (changed / (width * height)) * 100,
        area: changed > 0 ? `${area.left},${area.top} to ${area.right},${area.bottom}` : 'none',
      };
    },
    { a: fs.readFileSync(fileA).toString('base64'), b: fs.readFileSync(fileB).toString('base64'), inside },
  );

// --------------------------------------------------------------------------------- memory and CPU

/**
 * Reads each container's memory and processor use twice a second from the kernel's own counters.
 * `used` is what Docker shows: memory without the file cache the kernel can drop at any time. `program`
 * is the part of it that cannot be given back.
 */
export class Meter {
  phases = {};
  phase = 'start';

  constructor(copy, services) {
    this.copy = copy;
    this.services = services;
  }

  start() {
    this.timer = setInterval(() => this.read(), 500);
  }

  stop() {
    clearInterval(this.timer);
  }

  /** Looks the containers up again; call after they were started or replaced. */
  refresh() {
    this.folders = Object.fromEntries(
      this.services.map((service) => {
        const pid = this.copy.inspect(service, '{{.State.Pid}}');
        const group = fs.readFileSync(`/proc/${pid}/cgroup`, 'utf8').trim().split('::')[1];

        return [service, path.join('/sys/fs/cgroup', group)];
      }),
    );
    this.last = {};
  }

  read() {
    for (const [service, folder] of Object.entries(this.folders ?? {})) {
      try {
        const stat = fs.readFileSync(path.join(folder, 'memory.stat'), 'utf8');
        const value = (name) => Number(new RegExp(`^${name} (\\d+)`, 'm').exec(stat)?.[1] ?? 0);
        const current = Number(fs.readFileSync(path.join(folder, 'memory.current'), 'utf8'));
        const busy = Number(
          /^usage_usec (\d+)/m.exec(fs.readFileSync(path.join(folder, 'cpu.stat'), 'utf8'))?.[1] ?? 0,
        );
        const now = Date.now();
        const before = this.last[service];
        const entry = ((this.phases[this.phase] ??= {})[service] ??= { used: 0, program: 0, cores: 0 });

        entry.used = Math.max(entry.used, (current - value('inactive_file')) / 1024 / 1024);
        entry.program = Math.max(entry.program, (value('anon') + value('shmem')) / 1024 / 1024);

        if (before && now > before.now && busy >= before.busy) {
          entry.cores = Math.max(entry.cores, (busy - before.busy) / 1000 / (now - before.now));
        }

        this.last[service] = { now, busy };
      } catch {
        // The container is being replaced; the next refresh finds the new one.
      }
    }
  }

  table() {
    return Object.entries(this.phases).flatMap(([phase, services]) =>
      Object.entries(services).map(([service, { used, program, cores }]) => ({
        phase,
        service,
        usedMb: Math.round(used),
        programMb: Math.round(program),
        cores: Number(cores.toFixed(2)),
      })),
    );
  }
}
