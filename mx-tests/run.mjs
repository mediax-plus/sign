// Takes a throwaway copy of the signing app through a document's whole life: on the release before
// this one, on this one with the same database, back on the earlier one, and once more on this one
// with memory and processor limits. Started by .github/workflows/mx-test-copy.yml.
//
// Every person, document, password and key in it is invented or made for the run.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  attachmentBytes,
  check,
  comparePictures,
  Copy,
  drawPdf,
  Mailbox,
  makePdf,
  makeScan,
  Meter,
  oneTimeCode,
  results,
  run,
  scannedPage,
  sleep,
  step,
  until,
} from './lib.mjs';

const { chromium } = createRequire(path.join(process.env.TEST_DRIVER, 'package.json'))('playwright-core');

const here = path.dirname(fileURLToPath(import.meta.url));
const out = path.resolve(process.env.TEST_OUT);
const work = path.resolve(process.env.TEST_WORK);
const earlier = process.env.TEST_EARLIER_IMAGE;
const current = process.env.TEST_CURRENT_IMAGE;
const nodeVersion = /^FROM node:(\d+\.\d+\.\d+)-/m.exec(
  fs.readFileSync(path.join(here, '../docker/Dockerfile'), 'utf8'),
)?.[1];

const front = 'https://sign.localhost';
const team = 'mxtest';

const owner = { name: 'Mila Probić', email: 'mila.probic@mx-test.example', password: `Aa1!${crypto.randomUUID()}` };
const first = { name: 'Aleksandra Konstantinović-Radovanović Petrović', email: 'aleksandra@partner-one.example' };
const second = { name: 'Per Test', email: 'per@partner-two.example' };

for (const folder of ['mails', 'pdf', 'pictures']) {
  fs.mkdirSync(path.join(out, folder), { recursive: true });
}

const secret = (bytes) => crypto.randomBytes(bytes).toString('hex');

const copy = new Copy({ composeFile: path.join(here, 'compose.yml'), work, out });
const mailbox = new Mailbox();
const meter = new Meter(copy, ['app', 'database']);

const sealPassword = secret(24);

run('openssl', [
  ...['req', '-x509', '-newkey', 'rsa:3072', '-sha256', '-noenc', '-days', '30'],
  ...['-keyout', path.join(work, 'key.pem'), '-out', path.join(work, 'cert.pem')],
  ...['-subj', '/C=RS/O=Test Seal/CN=Test Seal', '-addext', 'keyUsage=critical,digitalSignature,nonRepudiation'],
]);
run('openssl', [
  ...['pkcs12', '-export', '-out', path.join(work, 'cert.p12'), '-name', 'Test Seal'],
  ...['-inkey', path.join(work, 'key.pem'), '-in', path.join(work, 'cert.pem'), '-passout', `pass:${sealPassword}`],
]);
// The app runs as user 1001, like GitHub's own user on this machine.
fs.chmodSync(path.join(work, 'cert.p12'), 0o444);

Object.assign(copy.settings, {
  TEST_DB_PASSWORD: secret(24),
  TEST_AUTH_SECRET: secret(32),
  TEST_ENCRYPTION_KEY: secret(32),
  TEST_ENCRYPTION_KEY_2: secret(32),
  TEST_SIGNING_PASSPHRASE: sealPassword,
});

const browser = await chromium.launch({ channel: 'chrome' });

let ownerContext;
let ownerPage;
let apiToken;
let authenticatorSecret;

// ------------------------------------------------------------------------------------------ browser

const newContext = async (options = {}) => {
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    viewport: { width: 1280, height: 900 },
    locale: 'en-GB',
    timezoneId: 'Europe/Belgrade',
    reducedMotion: 'reduce',
    ...options,
  });

  context.setDefaultTimeout(30_000);
  await context.addCookies([{ name: '__disable_animations', value: 'true', url: front }]);

  return context;
};

/** Runs `action` in a browser that is not signed in and closes it afterwards. */
const asVisitor = async (action, options) => {
  const context = await newContext(options);

  try {
    return await action(await context.newPage());
  } catch (error) {
    await picture(context.pages()[0], `stopped-${results.length}`).catch(() => {});
    throw error;
  } finally {
    await context.close();
  }
};

const picture = async (page, name, folder = 'pictures') => {
  const file = path.join(out, folder, `${name}.png`);

  fs.mkdirSync(path.dirname(file), { recursive: true });
  await page.screenshot({ path: file, animations: 'disabled', caret: 'hide' });

  return file;
};

/** Waits until the page's own code has taken an element over, so that what is typed there stays. */
const ready = async (page, selector) => {
  await page.locator(selector).first().waitFor({ state: 'attached' });
  await page.waitForFunction(
    (selector) =>
      Object.keys(document.querySelector(selector) ?? {}).some((key) => key.startsWith('__reactFiber')),
    selector,
  );
};

/** Calls the app the way its own pages do, signed in as the owner. */
const call = async (name, input) =>
  await ownerPage.evaluate(
    async ([name, input]) => {
      const response = await fetch(`/api/trpc/${name}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ json: input }),
      });
      const text = await response.text();

      if (!response.ok) {
        throw new Error(`${name} answered ${response.status}: ${text.slice(0, 400)}`);
      }

      return JSON.parse(text).result?.data?.json ?? null;
    },
    [name, input],
  );

const post = async (page, route, body) =>
  await page.evaluate(
    async ([route, body]) => {
      const response = await fetch(route, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
      const text = await response.text();

      try {
        return { status: response.status, body: JSON.parse(text) };
      } catch {
        return { status: response.status, body: text };
      }
    },
    [route, body],
  );

const signIn = async (page) => {
  await page.goto(`${front}/signin`);
  await ready(page, 'input[name="email"]');
  await page.locator('input[name="email"]').fill(owner.email);
  await page.locator('input[name="password"]').fill(owner.password);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();

  if (authenticatorSecret) {
    const dialog = page.getByRole('dialog');

    await dialog.waitFor();
    await dialog.locator('input').first().focus();
    await page.keyboard.type(await oneTimeCode(authenticatorSecret), { delay: 40 });
    await dialog.getByRole('button', { name: 'Sign in', exact: true }).click();
  }

  await page.waitForURL((url) => !url.pathname.startsWith('/signin'));
};

// ---------------------------------------------------------------------------------------- documents

const api = async (method, route, body) => {
  const isForm = body instanceof FormData;
  const response = await fetch(`${copy.direct}/api/v2/${route}`, {
    method,
    headers: {
      authorization: `Bearer ${apiToken}`,
      ...(body && !isForm ? { 'content-type': 'application/json' } : {}),
    },
    body: isForm ? body : body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();

  if (!response.ok) {
    throw new Error(`${method} ${route} answered ${response.status}: ${text.slice(0, 400)}`);
  }

  return text ? JSON.parse(text) : null;
};

// About 200 x 60 px at 100% zoom on an A4 page.
const signatureField = (positionX) => ({
  type: 'SIGNATURE',
  page: 1,
  positionX,
  positionY: 83.5,
  width: 25.2,
  height: 5.4,
});

const twoSigners = [
  {
    ...first,
    fields: [signatureField(10.1), { type: 'DATE', page: 1, positionX: 10.1, positionY: 76, width: 25.2, height: 3 }],
  },
  {
    ...second,
    fields: [
      signatureField(55.5),
      {
        ...{ type: 'TEXT', page: 1, positionX: 55.5, positionY: 76, width: 25.2, height: 3 },
        fieldMeta: { type: 'text', label: 'Concluded on', required: true },
      },
    ],
  },
];

const samplePdf = makePdf({ title: 'Test agreement' });

const createDocument = async ({ title, pdf = samplePdf, people = twoSigners, send = true }) => {
  const form = new FormData();

  form.append(
    'payload',
    JSON.stringify({
      title,
      type: 'DOCUMENT',
      recipients: people.map(({ name, email, fields }) => ({ name, email, role: 'SIGNER', fields })),
    }),
  );
  form.append('files', new File([pdf], `${title}.pdf`, { type: 'application/pdf' }));

  const { id } = await api('POST', 'envelope/create', form);
  const links = {};

  if (send) {
    const sent = await api('POST', 'envelope/distribute', {
      envelopeId: id,
      meta: {
        subject: `Please sign: ${title}`,
        message: 'Please read and sign this invented agreement.\n\nMila Probić',
      },
    });

    for (const recipient of sent.recipients) {
      links[recipient.email] = `${front}/sign/${recipient.token}`;
    }
  }

  return { id, title, pdf, links, envelope: await api('GET', `envelope/${id}`) };
};

const numbers = (field) => ({
  positionX: Number(field.positionX),
  positionY: Number(field.positionY),
  width: Number(field.width),
  height: Number(field.height),
});

const openSigning = async (page, link) => {
  await page.goto(link);
  await page.locator('img[data-page-number]').first().waitFor();
  await page.locator('.konva-container canvas').first().waitFor();
  await page.evaluate(() => document.fonts.ready);
};

const clickField = async (page, field) => {
  const canvas = page.locator('.konva-container canvas').first();

  await canvas.scrollIntoViewIfNeeded();

  const box = await canvas.boundingBox();
  const { positionX, positionY, width, height } = numbers(field);

  await canvas.click({
    position: {
      x: ((positionX + width / 2) / 100) * box.width,
      y: ((positionY + height / 2) / 100) * box.height,
    },
  });
};

const drawnText = async (page, field) =>
  await page.evaluate(
    (id) =>
      window.Konva.stages
        .find((stage) => stage.attrs.id === 'page-1')
        ?.findOne(`#${id}-text`)
        ?.text() ?? '',
    field.id,
  );

const withoutSpaces = (text) => text.replace(/[\s\u200b\u2060]+/g, '');

/** Opens the link from the mail, types the name, fills every field and completes. */
const sign = async (document, person, { typed = person.name, pictures } = {}) => {
  const recipient = document.envelope.recipients.find(({ email }) => email === person.email);
  const fields = document.envelope.fields.filter((field) => field.recipientId === recipient.id);

  await asVisitor(async (page) => {
    await openSigning(page, document.links[person.email]);

    await page.getByTestId('signature-pad-dialog-button').click();
    await page.getByRole('tab', { name: 'Type' }).click();
    await page.getByTestId('signature-pad-type-input').fill(typed);

    if (pictures) {
      await sleep(400);
      await picture(page, `${pictures}/typed-name`);
    }

    await page.getByRole('button', { name: 'Next', exact: true }).click();

    for (const field of fields.filter(({ type }) => type !== 'DATE')) {
      await clickField(page, field);

      if (field.type === 'TEXT') {
        await page.getByRole('dialog').locator('#custom-text').fill('1 December 2026');
        await page.getByRole('dialog').getByRole('button', { name: 'Enter', exact: true }).click();
      }

      const expected = withoutSpaces(field.type === 'TEXT' ? '1 December 2026' : typed);

      await until(`the ${field.type} field to be filled`, async () =>
        withoutSpaces(await drawnText(page, field)).includes(expected),
      );
    }

    await page.getByText('0 Fields Remaining').first().waitFor();

    if (pictures) {
      await sleep(400);
      await picture(page, `${pictures}/filled-page`);
    }

    await page.getByRole('button', { name: 'Complete', exact: true }).first().click();
    await page.getByRole('heading', { name: 'Are you sure?' }).waitFor();
    await page.getByRole('button', { name: 'Sign', exact: true }).click();
    await page.waitForURL('**/complete');
    await page.getByText('Document signed').first().waitFor();
  });
};

const completedMail = async (document, person, since) =>
  await mailbox.wait('signed by all parties', {
    to: person.email,
    subject: `${document.title}: signed by all parties`,
    since,
    timeout: 180_000,
  });

/**
 * What pdfsig says about the app's own seal, the first signature in the file. The second one is the
 * outside time stamp, which this version of the tool cannot read and answers with an error code.
 */
const readSeal = (file) => {
  let text = '';

  try {
    text = run('pdfsig', ['-nocert', file], { stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    text = String(error.stdout ?? '');
  }

  const [, seal = 'no signature found'] = text.split(/Signature #\d+:/);

  return { seal, count: text.split(/Signature #\d+:/).length - 1 };
};

/** Checks the sealed PDF a signer receives: the seal, what was drawn where, and the wording. */
const checkSealed = async (label, document, mail) => {
  const [attachment] = mail.attachments;
  const name = label.replace(/\W+/g, '-').toLowerCase();
  const file = path.join(out, 'pdf', `${name}.pdf`);

  fs.writeFileSync(file, attachmentBytes(attachment));
  check(`${label}: the attachment is named after the title`, attachment.filename === `${document.title}.pdf`);

  const { seal, count } = readSeal(file);
  check(
    `${label}: the seal is valid, with a time stamp after it`,
    /Signature is Valid/.test(seal) && /Common Name: Test Seal/.test(seal) && count === 2,
    `${/Signature Validation: (.*)/.exec(seal)?.[1]} ${count} signatures`,
  );

  const broken = Buffer.from(attachmentBytes(attachment));
  broken[Math.floor(broken.length / 3)] ^= 1;
  fs.writeFileSync(path.join(work, 'broken.pdf'), broken);

  const broke = readSeal(path.join(work, 'broken.pdf')).seal;
  check(
    `${label}: one changed byte breaks the seal`,
    !/Signature is Valid/.test(broke),
    /Signature Validation: (.*)/.exec(broke)?.[1] ?? broke,
  );

  const text = run('pdftotext', [file, '-']);
  check(`${label}: Documenso is not named in the sealed PDF`, !/documenso/i.test(text));
  check(
    `${label}: the certificate page names both signers`,
    document.envelope.recipients.every((recipient) => withoutSpaces(text).includes(withoutSpaces(recipient.email))),
  );

  const original = path.join(work, `${name}-original.pdf`);
  fs.writeFileSync(original, document.pdf);

  const [plain] = drawPdf(original, path.join(work, `${name}-original`));
  const sealedPages = drawPdf(file, path.join(out, 'pdf', name));
  const fields = document.envelope.fields.filter((field) => field.page === 1);
  const blank = await newContext();

  try {
    const page = await blank.newPage();
    const drawn = await comparePictures(page, plain, sealedPages[0], fields.map(numbers));

    check(
      `${label}: nothing is drawn outside the fields on the signed page`,
      drawn.sameSize && drawn.outside === 0,
      `${drawn.outside} changed pixels outside`,
    );
    // A typed name leaves far more ink than a date or a word, so each kind has a least amount.
    check(
      `${label}: every field is filled, the signatures with a name`,
      drawn.sameSize && fields.every(({ type }, index) => drawn.within[index] >= (type === 'SIGNATURE' ? 150 : 40)),
      fields.map(({ type }, index) => `${type.toLowerCase()} ${drawn.within?.[index]}`).join(', '),
    );
  } finally {
    await blank.close();
  }

  return file;
};

// -------------------------------------------------------------------------------------------- mails

const plainMail = (mail) =>
  [mail.from, mail.to.join(), mail.reply_to, mail.subject, mail.html, mail.text, (mail.attachments ?? []).length]
    .join('\n')
    .replace(/(https:\/\/sign\.localhost\/(?:sign|report|d)\/)[\w-]+/g, '$1LINK')
    .replace(/envelope_[a-z0-9]+/g, 'envelope_ID');

const checkMails = async (label, mails) => {
  const wrong = [];
  const images = new Set();

  mails.forEach((mail, index) => {
    const name = `${label}-${String(index + 1).padStart(2, '0')}-${mail.to[0]}-${mail.subject}`.replace(
      /[^\w.@-]+/g,
      '_',
    );

    fs.writeFileSync(path.join(out, 'mails', `${name.slice(0, 150)}.html`), mail.html);

    if (/documenso/i.test([mail.from, mail.subject, mail.html, mail.text].join('\n'))) {
      wrong.push(mail.subject);
    }

    for (const [, address] of mail.html.matchAll(/<img[^>]+src="([^"]+)"/g)) {
      images.add(address.replaceAll('&amp;', '&'));
    }
  });

  check(`${label}: no mail names Documenso in what people read`, wrong.length === 0, wrong.length ? wrong.join('; ') : `${mails.length} mails`);

  const missing = [];
  for (const address of images) {
    const { status } = await fetch(address.replace(front, copy.direct));

    if (status !== 200) {
      missing.push(`${address} ${status}`);
    }
  }
  check(`${label}: every picture in the mails loads`, images.size > 0 && missing.length === 0, missing.join('; '));
};

/** One document from sending to the sealed copy, with the same people and title every time. */
const wholeLife = async (label, options = {}) => {
  const since = Date.now();
  const document = await createDocument({ title: 'Test agreement' });

  await mailbox.wait('please sign', { to: first.email, subject: 'Please sign: Test agreement', since });
  await mailbox.wait('please sign', { to: second.email, subject: 'Please sign: Test agreement', since });
  await sign(document, first, options);
  await mailbox.wait('you signed', { to: first.email, subject: /^You signed Test agreement/, since });
  await sign(document, second);

  const mail = await completedMail(document, first, since);

  await completedMail(document, second, since);
  await sleep(5000);

  const mails = mailbox.since(since);

  await checkMails(label, mails);
  await checkSealed(label, document, mail);

  return { document, mails };
};

// ----------------------------------------------------------------------------------------- versions

const checkVersion = async (label, image, { node } = {}) => {
  const wanted = run('docker', ['image', 'inspect', '--format', '{{.Id}}', image]).trim();

  check(`${label}: the wanted image runs`, copy.inspect('app', '{{.Image}}') === wanted);

  if (node) {
    const version = copy.exec('app', 'node', '-v');
    check(`${label}: Node.js ${node} runs the app`, version === `v${node}`, version);
  }

  const signin = await (await fetch(`${copy.direct}/signin`)).text();
  check(`${label}: the sign-in page names Media eXperience`, signin.includes('<title>Sign in | Media eXperience</title>'));
  check(`${label}: the sign-in page offers no sign-up`, !signin.includes('href="/signup"'));

  check(`${label}: usage reporting is off`, /telemetry is disabled/i.test(copy.logs('app')));

  const certificate = await (await fetch(`${copy.direct}/api/certificate-status`)).json();
  check(`${label}: the app can seal`, certificate.isAvailable === true);

  const signup = await fetch(`${copy.direct}/signup`, { redirect: 'manual' });
  check(
    `${label}: the sign-up page sends to sign-in`,
    [301, 302, 303, 307, 308].includes(signup.status) && /signin/.test(signup.headers.get('location') ?? ''),
    `${signup.status} ${signup.headers.get('location')}`,
  );

  const wrongLink = await fetch(`${copy.direct}/sign/not-a-real-link`);
  check(
    `${label}: a wrong signing link answers 404 with our page`,
    wrongLink.status === 404 && /This link isn(&#x27;|')t valid/.test(await wrongLink.text()),
    wrongLink.status,
  );
};

/** Pictures of the same pages and the same documents, to set one release beside the other. */
const photograph = async (label, { done, half, draft }) => {
  const devices = {
    desktop: { viewport: { width: 1280, height: 900 } },
    phone: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  };

  for (const [device, options] of Object.entries(devices)) {
    for (const colorScheme of ['light', 'dark']) {
      await asVisitor(
        async (page) => {
          const name = (what) => `${label}/${what}-${device}-${colorScheme}`;

          for (const [what, address] of [
            ['sign-in', '/signin'],
            ['wrong-link', '/sign/not-a-real-link'],
            ['disclosure', '/articles/signature-disclosure'],
          ]) {
            await page.goto(`${front}${address}`);
            await page.evaluate(() => document.fonts.ready);
            await sleep(600);
            await picture(page, name(what));
          }

          await openSigning(page, half.links[second.email]);
          await sleep(1200);
          await picture(page, name('signing'));

          await page.goto(`${done.links[first.email]}/complete`);
          await page.getByText('Everyone has signed').first().waitFor();
          await sleep(1200);
          await picture(page, name('after-signing'));
        },
        { ...options, colorScheme },
      );
    }
  }

  for (const [what, address] of [
    ['staff-documents', `/t/${team}/documents`],
    ['staff-document', `/t/${team}/documents/${done.id}`],
    ['staff-editor', `/t/${team}/documents/${draft.id}/edit`],
  ]) {
    await ownerPage.goto(`${front}${address}`);
    await ownerPage.evaluate(() => document.fonts.ready);
    await sleep(2500);
    await picture(ownerPage, `${label}/${what}-desktop-light`);
  }
};

const comparePhotographs = async (before, after) => {
  const context = await newContext();
  const rows = [];

  try {
    const page = await context.newPage();

    for (const name of fs.readdirSync(path.join(out, 'pictures', before)).sort()) {
      const result = await comparePictures(
        page,
        path.join(out, 'pictures', before, name),
        path.join(out, 'pictures', after, name),
      );

      rows.push({ name, ...result });
      console.log(
        `     ${name}: ${result.sameSize ? `${result.percent.toFixed(3)}% of the pixels differ, area ${result.area}` : result.sizes}`,
      );
    }
  } finally {
    await context.close();
  }

  const cells = rows.map(
    ({ name, percent, sizes }) => `<h2>${name}: ${percent === undefined ? sizes : `${percent.toFixed(3)}% differs`}</h2>
<div><img src="pictures/${before}/${name}"><img src="pictures/${after}/${name}"></div>`,
  );

  fs.writeFileSync(
    path.join(out, 'compare.html'),
    `<!doctype html><meta charset="utf-8"><title>Earlier release and this one</title>
<style>body{font:15px system-ui;margin:24px}h2{font-size:15px}div{display:flex;gap:16px}img{max-width:49%;border:1px solid #ccc}</style>
<h1>Earlier release (left) and this one (right)</h1>
${cells.join('\n')}`,
  );

  return rows;
};

// --------------------------------------------------------------------------------------------- crowd

/** Many ordinary visits at once. Every third visitor hangs up while the page is still arriving. */
const crowd = async ({ seconds, visitors, addresses }) => {
  const agent = new http.Agent({ keepAlive: true, maxSockets: visitors });
  const tally = { answered: 0, hungUp: 0, failed: 0 };
  const end = Date.now() + seconds * 1000;

  const visit = async (address, leaves) =>
    await new Promise((resolve) => {
      let hasLeft = false;
      const request = http.get(`${copy.direct}${address}`, { agent, timeout: 60_000 }, (response) => {
        response.on('data', () => {
          if (leaves && response.statusCode === 200) {
            hasLeft = true;
            request.destroy();
          }
        });
        response.on('end', () => resolve(response.statusCode === 200 ? 'answered' : 'failed'));
        response.on('close', () => resolve(hasLeft ? 'hungUp' : 'failed'));
      });

      request.on('timeout', () => request.destroy());
      request.on('error', () => resolve(hasLeft ? 'hungUp' : 'failed'));
    });

  await Promise.all(
    Array.from({ length: visitors }, async (_, index) => {
      for (let turn = 0; Date.now() < end; turn++) {
        tally[await visit(addresses[(index + turn) % addresses.length], index % 3 === 0)]++;
      }
    }),
  );
  agent.destroy();

  return tally;
};

// ---------------------------------------------------------------------------------------------- run

/** Runs one part; when it stops, that is a failed check and the next part still runs. */
const part = async (name, action) => {
  step(name);

  try {
    return await action();
  } catch (error) {
    check(`"${name}" ran to its end`, false, error.message.split('\n')[0].slice(0, 300));
    console.error(error.stack?.split('\n').slice(0, 6).join('\n'));
    await picture(ownerPage, `stopped-owner-${results.length}`).catch(() => {});
    copy.keepLog();

    try {
      console.log(
        copy.sql(
          `SELECT "submittedAt"::time(0), status, retried, name FROM "BackgroundJob" WHERE "submittedAt" > now() - interval '5 minutes' AND status <> 'COMPLETED' ORDER BY 1`,
        ) || '     every background job of the last five minutes is done',
      );
    } catch {
      // The database is not there.
    }

    return null;
  }
};

/** Takes back a document that was already sent. Only people who were already invited hear of it. */
const withdraw = async (label) =>
  await part(`${label}: a withdrawn document`, async () => {
    const since = Date.now();
    const withdrawn = await createDocument({ title: 'Withdrawn agreement' });

    await until('both invitations to be noted as sent', () =>
      copy
        .sql(`SELECT count(*) = 2 FROM "Recipient" WHERE "envelopeId" = '${withdrawn.id}' AND "sendStatus" = 'SENT'`)
        .includes('t'),
    );
    await api('POST', 'envelope/delete', { envelopeId: withdrawn.id });

    const page = await fetch(withdrawn.links[first.email].replace(front, copy.direct));
    check(`${label}: a withdrawn document no longer opens for signing`, page.status === 404, page.status);

    await mailbox.wait('cancelled', { to: first.email, subject: /Cancell?ed/, since, timeout: 45_000 });
    check(`${label}: the signers hear that it was withdrawn`, true);
    await checkMails(`${label}, withdrawn`, mailbox.since(since));
  });

/**
 * One document signed by people with every kind of name, to see how the certificate page of the sealed
 * PDF sets them: plain letters are drawn in the handwriting font, names with others in a wider one.
 */
const names = [
  'Per Test',
  'Dragoslav Obradović',
  'Šćepan Đurđević-Stanković',
  first.name,
  'Aleksandra Konstantinovic-Radovanovic Petrovic',
  'Kovács-Szentgyörgyi Erzsébet Boglárka',
];

const nameTrial = async (label, { wholeWords }) =>
  await part(`${label}: names on the certificate page`, async () => {
    const since = Date.now();
    const people = names.map((name, index) => ({
      name,
      email: `${name === first.name ? 'aleksandra.konstantinovic-radovanovic' : `signer-${index + 1}`}@partner-names.example`,
      fields: [{ ...signatureField(index % 2 === 0 ? 10.1 : 55.5), positionY: 64 + Math.floor(index / 2) * 7 }],
    }));
    const document = await createDocument({ title: 'Six names', people });

    for (const person of people) {
      await sign(document, person);
    }

    const mail = await completedMail(document, people[0], since);
    const file = path.join(out, 'pdf', `names-${label.replace(/\W+/g, '-')}.pdf`);

    fs.writeFileSync(file, attachmentBytes(mail.attachments[0]));
    drawPdf(file, file.replace(/\.pdf$/, ''), 150);

    // Every word of every name has to be found whole twice, in the name column and in the signature
    // box, every word of every address once, and no line may start with a hyphen.
    const text = run('pdftotext', ['-f', '3', file, '-']);
    const wanted = new Map();

    for (const word of names.flatMap((name) => name.split(/[\s-]+/))) {
      wanted.set(word, (wanted.get(word) ?? 0) + 2);
    }

    for (const word of people.flatMap(({ email }) => email.split(/[.@-]+/))) {
      wanted.set(word, (wanted.get(word) ?? 0) + 1);
    }

    const broken = [
      ...[...wanted].filter(([word, times]) => text.split(word).length - 1 < times).map(([word]) => word),
      ...text.split('\n').filter((line) => /^\s*-/.test(line)),
    ];

    if (wholeWords) {
      check(`${label}: the certificate page keeps every word of a name and an address whole`, broken.length === 0, broken.join('; '));
    } else {
      console.log(`     words broken in two: ${broken.join('; ') || 'none'}`);
    }
  });

const main = async () => {
  await mailbox.listen(8025);

  console.log(`Earlier release: ${earlier}\nThis release:    ${current}`);
  console.log(`The long name has ${first.name.length} characters.`);

  // ------------------------------------------------------------------------------------ earlier one
  step('The earlier release: accounts, look and the first documents');
  await copy.up({ TEST_APP_IMAGE: earlier });
  meter.refresh();
  meter.start();
  check(
    'the first part runs without limits',
    ['app', 'database'].every((service) => copy.inspect(service, '{{.HostConfig.Memory}} {{.HostConfig.NanoCpus}}') === '0 0'),
  );

  // Custom look and no foot line for every new organisation.
  copy.sql(
    `UPDATE "SubscriptionClaim" SET flags = flags || '{"allowCustomBranding": true, "hidePoweredBy": true}'::jsonb WHERE id = 'free'`,
  );

  ownerContext = await newContext();
  ownerPage = await ownerContext.newPage();
  await ownerPage.goto(`${front}/signin`);

  const signedUp = await post(ownerPage, '/api/auth/email-password/signup', owner);
  check('an account can be made while sign-up is on', signedUp.status === 201, signedUp.status);

  const stranger = await post(ownerPage, '/api/auth/email-password/signup', {
    ...owner,
    email: 'stranger@elsewhere.example',
  });
  check('an address outside the allowed domain is refused', stranger.status === 400, stranger.status);

  const confirmation = await mailbox.wait('confirm the address', { to: owner.email, subject: /./ });
  const [confirmationLink] = /https:\/\/sign\.localhost\/verify-email\/[\w-]+/.exec(confirmation.html) ?? [];
  await ownerPage.goto(confirmationLink);
  await until('the address to be confirmed', () =>
    copy.sql(`SELECT "emailVerified" IS NOT NULL FROM "User" WHERE email = '${owner.email}'`).includes('t'),
  );

  await ownerContext.clearCookies();
  await ownerContext.addCookies([{ name: '__disable_animations', value: 'true', url: front }]);
  await signIn(ownerPage);

  const cookies = (await ownerContext.cookies()).map(({ name }) => name);
  check('the session cookie keeps its name', cookies.includes('__Secure-sessionId'), cookies.join(', '));

  await call('organisation.create', { name: 'Test organisation' });
  const organisationId = copy.sql(`SELECT id FROM "Organisation" WHERE name = 'Test organisation'`);
  await call('team.create', { organisationId, teamName: 'Test team', teamUrl: team, inheritMembers: true });
  const teamId = Number(copy.sql(`SELECT id FROM "Team" WHERE url = '${team}'`));

  const look = {
    organisationId,
    data: {
      documentDateFormat: 'dd.MM.yyyy HH:mm',
      brandingEnabled: true,
      brandingUrl: '',
      brandingCompanyDetails: 'Test organisation, 1 Invented Street, Belgrade',
      brandingColors: {
        primary: '#0b2035',
        foreground: '#0b2035',
        primaryForeground: '#ffffff',
        border: '#e6e6e6',
        ring: '#3b4659',
      },
      brandingCss: fs.readFileSync(path.join(here, 'signing-pages.css'), 'utf8'),
      emailReplyTo: owner.email,
    },
  };

  await ownerPage.goto(`${front}/t/${team}/documents`);

  const saved = await call('organisation.settings.update', look);
  check('our page styles are accepted whole', (saved?.cssWarnings ?? []).length === 0);
  await ownerPage.evaluate(async (organisationId) => {
    const form = new FormData();
    const logo = await (await fetch('/mx-logo-tile.png')).blob();

    form.append('payload', JSON.stringify({ organisationId }));
    form.append('brandingLogo', new File([logo], 'logo.png', { type: 'image/png' }));

    const response = await fetch('/api/trpc/organisation.settings.updateBrandingLogo', { method: 'POST', body: form });

    if (!response.ok) {
      throw new Error(`the logo was refused: ${response.status} ${(await response.text()).slice(0, 300)}`);
    }
  }, organisationId);

  apiToken = (await call('apiToken.create', { teamId, tokenName: 'test', expirationDate: null })).token;

  const setup = await post(ownerPage, '/api/auth/two-factor/setup');
  const enabled = await post(ownerPage, '/api/auth/two-factor/enable', { code: await oneTimeCode(setup.body.secret) });
  authenticatorSecret = setup.body.secret;
  check('two-step sign-in can be switched on', enabled.status === 200, enabled.status);

  await copy.up({ TEST_DISABLE_SIGNUP: 'true' });
  meter.refresh();
  await checkVersion('earlier release', earlier);

  meter.phase = 'earlier release, two signers';
  const before = await wholeLife('earlier release', { pictures: 'earlier' });

  const half = await createDocument({ title: 'Half-signed agreement' });
  await sign(half, first);
  const draft = await createDocument({ title: 'Draft agreement', send: false });

  await withdraw('earlier release');
  await nameTrial('earlier release', { wholeWords: false });
  await photograph('earlier', { done: before.document, half, draft });

  const migrationsBefore = copy.sql('SELECT count(*) FROM "_prisma_migrations" WHERE finished_at IS NOT NULL');
  const storedBefore = copy.sql(
    'SELECT (SELECT count(*) FROM "Envelope") || \' \' || (SELECT count(*) FROM "Recipient") || \' \' || (SELECT count(*) FROM "Field") || \' \' || (SELECT count(*) FROM "DocumentAuditLog")',
  );

  // --------------------------------------------------------------------------------------- this one
  step('This release on the same database');
  await copy.up({ TEST_APP_IMAGE: current });
  meter.refresh();
  meter.phase = 'this release, idle and pages';
  await checkVersion('this release', current, { node: nodeVersion });

  const migrationsAfter = copy.sql('SELECT count(*) FROM "_prisma_migrations" WHERE finished_at IS NOT NULL');
  const unfinished = copy.sql('SELECT count(*) FROM "_prisma_migrations" WHERE finished_at IS NULL');
  check(
    'the database changes are in, none is stuck',
    Number(migrationsAfter) >= Number(migrationsBefore) && unfinished === '0',
    `${migrationsBefore} before, ${migrationsAfter} now`,
  );
  check(
    'documents, people, fields and history are all still there',
    copy.sql(
      'SELECT (SELECT count(*) FROM "Envelope") || \' \' || (SELECT count(*) FROM "Recipient") || \' \' || (SELECT count(*) FROM "Field") || \' \' || (SELECT count(*) FROM "DocumentAuditLog")',
    ) === storedBefore,
    storedBefore,
  );

  await ownerPage.goto(`${front}/t/${team}/documents`);
  check('the owner is still signed in', ownerPage.url().endsWith(`/t/${team}/documents`), ownerPage.url());

  await photograph('this', { done: before.document, half, draft });

  const reminderSince = Date.now();
  const waiting = await createDocument({ title: 'Agreement that waits' });


  await part('A document sent by the earlier release is finished on this one', async () => {
    const halfSince = Date.now();

    await sign(half, second);
    await checkSealed('sent before the update, finished after it', half, await completedMail(half, first, halfSince));
  });

  step('A whole document on this release');
  meter.phase = 'this release, two signers';
  const after = await wholeLife('this release', { pictures: 'this' });

  await part('Pictures, earlier release against this one', async () => await comparePhotographs('earlier', 'this'));

  const sorted = (mails) => mails.map(plainMail).sort();
  const [mailsBefore, mailsAfter] = [sorted(before.mails), sorted(after.mails)];
  const different = mailsBefore.filter((mail, index) => mail !== mailsAfter[index]);

  fs.writeFileSync(path.join(out, 'mails-earlier.txt'), mailsBefore.join('\n\n=========\n\n'));
  fs.writeFileSync(path.join(out, 'mails-this.txt'), mailsAfter.join('\n\n=========\n\n'));
  check(
    'the mails are the same as on the earlier release',
    mailsBefore.length === mailsAfter.length && different.length === 0,
    `${mailsBefore.length} and ${mailsAfter.length} mails, ${different.length} differ`,
  );
  check(
    'replies go to the owner',
    after.mails.filter(({ to }) => to[0] !== owner.email).every((mail) => [mail.reply_to].flat().includes(owner.email)),
  );

  const uploaded = await part('The same from the pages: upload, fields, send', async () => {
    const pagesSince = Date.now();
    await ownerPage.goto(`${front}/t/${team}/documents`);
    await ready(ownerPage, '[data-testid="document-upload-input"]');
    await ownerPage.getByTestId('document-upload-input').first().setInputFiles({
      name: 'Uploaded agreement.pdf',
      mimeType: 'application/pdf',
      buffer: samplePdf,
    });
    await ownerPage.waitForURL(/\/documents\/envelope_[^/]+\/edit/);
    await ready(ownerPage, '[data-testid="signer-email-input"]');
    await ownerPage.getByTestId('signer-email-input').first().fill(second.email);
    await ownerPage.locator('input[placeholder^="Recipient "]').first().fill(second.name);
    await sleep(1500);
    await ownerPage.getByTestId('envelope-editor-step-addFields').first().click();
    await ownerPage.getByText('Selected Recipient').waitFor();

    const editorCanvas = ownerPage.locator('.konva-container canvas').first();
    await editorCanvas.waitFor();
    await ownerPage.getByRole('button', { name: 'Signature', exact: true }).click();
    await editorCanvas.click({ position: { x: 200, y: 320 } });
    await ownerPage.getByText('1 Field', { exact: true }).first().waitFor();
    await picture(ownerPage, 'this/editor-fields');
    await sleep(1500);
    await ownerPage.getByTestId('envelope-editor-step-upload').first().click();
    await ownerPage.locator('button[title="Send Envelope"]').click();
    await ownerPage.getByRole('heading', { name: 'Send Document' }).waitFor();
    await ownerPage.locator('input[name="meta.subject"]').fill('Please sign: Uploaded agreement');
    await ownerPage.locator('textarea[name="meta.message"]').fill('Please sign this invented agreement.');
    await picture(ownerPage, 'this/send-dialog');
    await ownerPage.getByRole('button', { name: 'Send', exact: true }).click();

    const uploadedMail = await mailbox.wait('please sign', {
      to: second.email,
      subject: 'Please sign: Uploaded agreement',
      since: pagesSince,
    });
    const uploadedId = copy.sql(`SELECT id FROM "Envelope" WHERE title = 'Uploaded agreement'`);
    check('the title drops ".pdf"', uploadedId.startsWith('envelope_'), uploadedId);

    const uploaded = {
      id: uploadedId,
      title: 'Uploaded agreement',
      pdf: samplePdf,
      links: { [second.email]: /https:\/\/sign\.localhost\/sign\/[\w-]+/.exec(uploadedMail.html)?.[0] },
      envelope: await api('GET', `envelope/${uploadedId}`),
    };
    await sign(uploaded, second, { typed: 'Per Test' });
    await checkSealed('uploaded on the pages', uploaded, await completedMail(uploaded, second, pagesSince));

    return uploaded;
  });

  // The app looks for due reminders every quarter of an hour; this one is made due now.
  const automaticSince = Date.now();
  copy.sql(
    `UPDATE "Recipient" SET "nextReminderAt" = now() - interval '1 minute' WHERE id = ${Number(waiting.envelope.recipients.find(({ email }) => email === first.email).id)}`,
  );

  const refused = await part('Reminders and a refusal', async () => {
    const otherSince = Date.now();
    const waitingPerson = waiting.envelope.recipients.find(({ email }) => email === second.email);
    await api('POST', 'envelope/redistribute', { envelopeId: waiting.id, recipients: [waitingPerson.id] });
    await mailbox.wait('reminder sent by hand', {
      to: second.email,
      subject: 'Reminder: Please sign: Agreement that waits',
      since: otherSince,
    });
    check('a reminder sent by hand arrives', true);

    const refused = await createDocument({ title: 'Refused agreement' });
    await asVisitor(async (page) => {
      await openSigning(page, refused.links[second.email]);
      await page.getByRole('button', { name: 'Reject Document' }).first().click();
      await page.getByRole('dialog').locator('textarea').fill('The invented price is wrong.');
      await page.getByRole('dialog').getByRole('button', { name: 'Reject Document' }).click();
      await page.waitForURL('**/rejected');
      await picture(page, 'this/after-rejecting');
    });
    await mailbox.wait('rejected', { to: owner.email, subject: /Rejected by Per Test/, since: otherSince });
    await mailbox.wait('rejection confirmed', { to: second.email, subject: /Rejection Confirmed/, since: otherSince });
    check('a refusal reaches the owner and is confirmed to the signer', true);

    await checkMails('reminders and refusal', mailbox.since(otherSince));

    return refused;
  });

  await withdraw('this release');
  await nameTrial('this release', { wholeWords: true });

  await part('Two-step sign-in with the secret stored by the earlier release', async () => {
    await ownerPage.goto(`${front}/t/${team}/documents`);
    await post(ownerPage, '/api/auth/signout');
    await ownerContext.clearCookies();
    await signIn(ownerPage);
    check('the owner can sign in with a one-time code', !ownerPage.url().includes('/signin'), ownerPage.url());

    const savedAgain = await (async () => {
      await ownerPage.goto(`${front}/t/${team}/documents`);

      return await call('organisation.settings.update', look);
    })();
    check('our page styles are still accepted whole', (savedAgain?.cssWarnings ?? []).length === 0);
  });

  await part('The automatic reminder', async () => {
    await mailbox.wait('automatic reminder', {
      to: first.email,
      subject: 'Reminder: Please sign: Agreement that waits',
      since: automaticSince,
      timeout: 17 * 60_000,
    });
    check('the automatic reminder arrives', true, `${Math.round((Date.now() - automaticSince) / 1000)} s`);
    check('no reminder was sent twice', mailbox.since(reminderSince).filter(({ subject, to }) => subject.startsWith('Reminder: ') && to[0] === first.email).length === 1);
  });

  // ------------------------------------------------------------------------------------------- back
  await part('Back to the earlier release on the changed database', async () => {
    const backHalf = await createDocument({ title: 'Agreement across the step back' });
    await sign(backHalf, first);

    // The worst moment to go back: the newest database change is marked as unfinished, as after a stop in
    // the middle of it. Prisma then refuses to go on (P3009), and the app has to start all the same.
    copy.sql(
      'UPDATE "_prisma_migrations" SET finished_at = NULL WHERE id = (SELECT id FROM "_prisma_migrations" ORDER BY started_at DESC LIMIT 1)',
    );
    await copy.up({ TEST_APP_IMAGE: earlier });
    meter.refresh();
    meter.phase = 'earlier release again';
    await checkVersion('back on the earlier release', earlier);
    check('the earlier release starts although a database change is marked as unfinished', /P3009/.test(copy.logs('app')));
    copy.sql('UPDATE "_prisma_migrations" SET finished_at = now() WHERE finished_at IS NULL');

    const opened = [];
    for (const document of [before.document, half, after.document, uploaded, waiting, refused, backHalf].filter(Boolean)) {
      await ownerPage.goto(`${front}/t/${team}/documents/${document.id}`);
      const isShown = await ownerPage
        .getByRole('heading', { name: document.title })
        .first()
        .waitFor({ timeout: 15_000 })
        .then(() => true)
        .catch(() => false);
      const history = await ownerPage.goto(`${front}/t/${team}/documents/${document.id}/logs`);

      opened.push(`${document.title}: ${isShown && history.status() === 200 ? 'opens' : 'DOES NOT OPEN'}`);
    }
    check(
      'every document made on either release opens, with its history',
      opened.every((line) => line.endsWith(': opens')),
      opened.join('; '),
    );

    const backSince = Date.now();
    await sign(backHalf, second);
    await checkSealed('started after the update, finished after the step back', backHalf, await completedMail(backHalf, first, backSince));
    await wholeLife('earlier release again');
  });

  // ------------------------------------------------------------------------------------ with limits
  await part('This release again, with limits', async () => {
    await copy.up({
      TEST_APP_IMAGE: current,
      TEST_APP_MEMORY: process.env.LIMIT_APP_MEMORY,
      TEST_APP_CPUS: process.env.LIMIT_APP_CPUS,
      TEST_DB_MEMORY: process.env.LIMIT_DB_MEMORY,
      TEST_DB_CPUS: process.env.LIMIT_DB_CPUS,
    });
    meter.refresh();
    meter.phase = 'with limits, pages';

    const { services } = JSON.parse(copy.compose('config', '--format', 'json'));
    const planned = (variable) => [
      Number.parseInt(process.env[`LIMIT_${variable}_MEMORY`], 10) * 1024 * 1024,
      Number(process.env[`LIMIT_${variable}_CPUS`]),
    ];

    for (const [service, variable] of [
      ['app', 'APP'],
      ['database', 'DB'],
    ]) {
      const { mem_limit: memory, memswap_limit: withSwap, cpus, cpu_shares: shares } = services[service];
      const inForce = copy
        .inspect(service, '{{.HostConfig.Memory}} {{.HostConfig.MemorySwap}} {{.HostConfig.NanoCpus}} {{.HostConfig.CpuShares}}')
        .split(' ')
        .map(Number);
      const [bytes, cores] = planned(variable);

      check(
        `the ${service} container runs with the planned limits`,
        [bytes, bytes, cores * 1e9, 512].every((value, index) => inForce[index] === value) &&
          [bytes, bytes, cores, 512].every((value, index) => Number([memory, withSwap, cpus, shares][index]) === value),
        `in force ${inForce.join(' ')}; read by docker compose ${JSON.stringify([memory, withSwap, cpus, shares])}`,
      );
    }

    await checkVersion('with limits', current, { node: nodeVersion });

    meter.phase = 'with limits, crowd';
    const started = [copy.inspect('app', '{{.State.StartedAt}}'), copy.inspect('database', '{{.State.StartedAt}}')].join();
    let slowestHealth = 0;
    const healthTimer = setInterval(async () => {
      const asked = Date.now();

      await fetch(`${copy.direct}/api/health`).catch(() => null);
      slowestHealth = Math.max(slowestHealth, Date.now() - asked);
    }, 2000);
    const tally = await crowd({
      seconds: 60,
      visitors: 120,
      addresses: ['/signin', waiting.links[first.email].replace(front, ''), '/articles/signature-disclosure'],
    });
    clearInterval(healthTimer);
    // A kept-open connection can close just as it is used again, so one in a hundred may fail.
    check(
      'a crowd is served within the limits',
      tally.answered >= 200 && tally.hungUp >= 50 && tally.failed * 100 <= tally.answered,
      `${tally.answered} pages answered, ${tally.hungUp} visitors hung up, ${tally.failed} failed, slowest health answer ${slowestHealth} ms`,
    );
    meter.phase = 'with limits, after the crowd';

    const quiet = Date.now();
    await until('the app to be quick again', async () => {
      const asked = Date.now();

      return (await fetch(`${copy.direct}/api/health`)).ok && Date.now() - asked < 500;
    });
    check('the app answers quickly again after a crowd', true, `${Date.now() - quiet} ms`);
    check(
      'neither container stopped or ran out of memory',
      [copy.inspect('app', '{{.State.StartedAt}}'), copy.inspect('database', '{{.State.StartedAt}}')].join() === started &&
        copy.inspect('app', '{{.RestartCount}} {{.State.OOMKilled}}') === '0 false' &&
        copy.inspect('database', '{{.RestartCount}} {{.State.OOMKilled}}') === '0 false',
    );
    await wholeLife('with limits, after the crowd');
  });

  // -------------------------------------------------------------------------------- memory by size
  await part('How much memory a document needs, by its size', async () => {
    const scan = await asVisitor(async (page) => await scannedPage(page));
    const scans = [5, 10, 15, 19].map((megabytes) => {
      const pages = Math.max(1, Math.floor((megabytes * 1024 * 1024) / (scan.jpeg.length + 600)));

      return { name: `scan, ${megabytes} MB`, pdf: makeScan({ ...scan, pages }), pages };
    });
    const documents = [
      { name: 'plain, small', pdf: samplePdf, pages: 2 },
      ...scans,
      { name: 'raw pictures, 19 MB', pdf: makePdf({ title: 'Large', pages: 6, pictureMegabytes: 3.15 }), pages: 6 },
    ];
    const rows = [];

    for (const limit of process.env.TRY_APP_MEMORY.split(' ')) {
      for (const { name, pdf, pages } of documents) {
        await copy.up({ TEST_APP_IMAGE: current, TEST_APP_MEMORY: limit });
        copy.compose('restart', 'app');
        await copy.up();
        meter.refresh();
        meter.phase = `limit ${limit === '0' ? 'none' : limit}: ${name}`;

        const since = Date.now();
        const started = copy.inspect('app', '{{.State.StartedAt}}');
        let outcome = 'signed and sealed';

        try {
          const document = await createDocument({ title: `Size ${name} ${limit}`, pdf, people: [twoSigners[1]] });

          await sign(document, second);
          await completedMail(document, second, since);
        } catch (error) {
          outcome = `STOPPED: ${error.message.split('\n')[0].slice(0, 90)}`;
        }

        if (copy.inspect('app', '{{.State.StartedAt}}') !== started) {
          outcome += '; the app ran out of memory and started again';
        }

        const { app, database } = meter.phases[meter.phase];

        rows.push(
          `| ${limit === '0' ? 'none' : limit} | ${name}, ${pages} pages, ${(pdf.length / 1048576).toFixed(1)} MB | ${Math.round(app.program)} | ${Math.round(database.program)} | ${Math.round((Date.now() - since) / 1000)} s | ${outcome} |`,
        );
        console.log(`     ${rows.at(-1)}`);

        if (limit !== '0') {
          check(`within ${limit}: a document of the kind "${name}" goes through`, outcome === 'signed and sealed', outcome);
        }
      }
    }

    // Two of the largest at the same moment: worth knowing, not a promise.
    await copy.up({ TEST_APP_MEMORY: process.env.LIMIT_APP_MEMORY });
    copy.compose('restart', 'app');
    await copy.up();
    meter.refresh();
    meter.phase = 'two scans of 19 MB at once';

    const started = copy.inspect('app', '{{.State.StartedAt}}');
    const pair = await Promise.allSettled(
      ['Pair one', 'Pair two'].map(async (title) => {
        const since = Date.now();
        const document = await createDocument({ title, pdf: scans.at(-1).pdf, people: [twoSigners[1]] });

        await sign(document, second);
        await completedMail(document, second, since);
      }),
    );
    const restarted = copy.inspect('app', '{{.State.StartedAt}}') !== started;

    rows.push(
      `| ${process.env.LIMIT_APP_MEMORY} | two scans of 19 MB at once | ${Math.round(meter.phases[meter.phase].app.program)} | ${Math.round(meter.phases[meter.phase].database.program)} | | ${pair.filter(({ status }) => status === 'fulfilled').length} of 2 signed and sealed${restarted ? '; the app ran out of memory and started again' : ''} |`,
    );
    console.log(`     ${rows.at(-1)}`);

    fs.writeFileSync(
      path.join(out, 'memory.md'),
      [
        '',
        '| App memory limit | Document | App, highest (MB) | Database, highest (MB) | Time | Outcome |',
        '|---|---|---|---|---|---|',
        ...rows,
      ].join('\n'),
    );
  });
};

let stopped = null;

try {
  await main();
} catch (error) {
  stopped = error;
  check('the run reached its end', false, error.message.split('\n')[0]);
  console.error(error);

  if (ownerPage) {
    await picture(ownerPage, 'stopped-owner').catch(() => {});
  }
} finally {
  meter.stop();

  for (const service of ['app', 'database']) {
    try {
      fs.writeFileSync(path.join(out, `${service}.log`), copy.logs(service));
    } catch {
      // Nothing was started.
    }
  }

  const failed = results.filter(({ ok }) => !ok);
  const table = meter.table();

  fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify({ results, table }, null, 2));

  const report = [
    `## ${failed.length === 0 ? 'All checks passed' : `${failed.length} of ${results.length} checks failed`}`,
    '',
    ...failed.map(({ name, detail }) => `- FAILED: ${name}${detail ? ` (${detail})` : ''}`),
    '',
    '| Phase | Container | Memory in use, highest (MB) | Of it what cannot be given back (MB) | Processor cores, highest |',
    '|---|---|---|---|---|',
    ...table.map((row) => `| ${row.phase} | ${row.service} | ${row.usedMb} | ${row.programMb} | ${row.cores} |`),
    '',
    ...results.map(({ ok, name, detail }) => `- ${ok ? 'ok' : 'FAILED'}: ${name}${detail ? ` (${detail})` : ''}`),
  ].join('\n');

  fs.writeFileSync(path.join(out, 'report.md'), report);
  console.log(`\n${report.split('\n').slice(0, 12 + table.length + failed.length).join('\n')}`);

  mailbox.close();
  await browser.close();
  process.exitCode = failed.length > 0 || stopped ? 1 : 0;
}
