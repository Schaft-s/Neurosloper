/* Run against a local or consent-guarded instance. Every submitted review is local. */
const {chromium} = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

const base = process.env.EDITOR_TEST_URL || 'http://127.0.0.1:8000';
const names = ['etiketki.md', 'fonoteka.html', 'korobka.pptx'];
const examples = path.resolve(__dirname, '../examples/demo');

(async () => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined, args: ['--no-sandbox'],
  });
  try {
    const page = await browser.newPage({viewport: {width: 360, height: 800}});
    const errors = [], reviews = [], external = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('request', r => {
      const url = new URL(r.url());
      if (url.protocol.startsWith('http') && url.origin !== new URL(base).origin) external.push(url.origin);
      if (url.pathname === '/review') reviews.push(r);
    });
    async function press(selector) {
      await page.locator(selector).focus();
      await page.keyboard.press('Enter');
    }
    async function fits() {
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    }
    await page.goto(base);
    await page.locator('#draft').fill('Собственный черновик');
    await page.locator('[name=context]').fill('Собственный бриф');
    await press('#tab-showcase');
    await page.keyboard.press('Tab');
    assert.equal(await page.locator(':focus').getAttribute('data-example'), names[0]);
    for (const [index, name] of names.entries()) {
      const loaded = page.waitForResponse(r => new URL(r.url()).pathname === '/examples/' + name);
      await press('[data-example="' + name + '"]');
      const example = await (await loaded).json();
      await page.locator('#showcase-download').waitFor();
      assert.equal(await page.locator('[name=context]').inputValue(), example.brief);
      assert.equal(await page.locator('[data-example="' + name + '"]').getAttribute('aria-pressed'), 'true');
      assert.equal(reviews.length, index);
      const formatted = ['fonoteka.html', 'korobka.pptx'].includes(name);
      if (name === 'fonoteka.html') {
        await page.frameLocator('#document-surface iframe').getByRole('heading', {name:'Если оборвалась загрузка записи'}).waitFor();
      }
      if (name === 'korobka.pptx') {
        assert.equal(example.slides, 3);
        const images = [];
        for (const slide of [0, 1, 2]) {
          if (slide) await page.getByRole('button', {name:'Вперёд'}).click();
          await page.waitForFunction(n => {
            const img = document.querySelector('#document-surface img');
            return img?.alt === 'Слайд ' + n && img.naturalWidth > 0;
          }, slide + 1);
          images.push(await page.locator('#document-surface img').screenshot());
        }
        assert.notDeepEqual(images[0], images[1]);
        assert.notDeepEqual(images[1], images[2]);
        assert.equal(reviews.length, index);
      }
      assert.equal(await page.locator('#result').innerText(), '');
      assert.equal(await page.locator('[name=share_document]').isChecked(), false);
      assert.equal(reviews.length, index);
      const file = await fs.readFile(path.join(examples, name));
      const downloaded = page.waitForEvent('download');
      await press('#showcase-download');
      assert.deepEqual(await fs.readFile(await (await downloaded).path()), file);

      const model = page.locator('#mode-models');
      const local = page.locator('[name=analysis_mode][value=local]');
      assert.equal(await local.isChecked(), true);
      if (await model.isEnabled()) {
        await model.check();
        assert.equal(await page.locator('[name=share_document]').isChecked(), false);
        await press('#review');
        assert.equal(await page.locator(':focus').getAttribute('name'), 'share_document');
        await local.check();
      } else {
        assert.ok(await page.locator('#model-availability').isVisible());
      }
      assert.equal(reviews.length, index);
      const reply = page.waitForResponse(r => new URL(r.url()).pathname === '/review');
      await press('#review');
      const job = await (await reply).json();
      if (formatted) await page.getByRole('button', {name:'Текст и правки'}).click();
      assert.equal(job.name, name);
      assert.equal(Object.hasOwn(job, 'saved_review'), false);
      assert.equal(job.revision_hash, example.revision);
      assert.equal(job.detector, 'offline');
      assert.equal(job.document_model_consent, false);
      assert.deepEqual(job.stages, []);
      assert.equal(job.context, example.brief);
      assert.equal(job.review_view.incomplete, false);
      assert.deepEqual(job.blocks.map(b => b.text), example.blocks.map(b => b.text));
      const changes = page.locator('#draft-review .inline-pair');
      await changes.waitFor();
      assert.equal(await changes.count(), 1);
      assert.ok(await changes.locator('.inline-proposal mark').textContent());
      assert.equal(await page.locator('#review-count').textContent(), '1 замечание');
      await page.getByRole('checkbox', {name:'Принять правки'}).check();
      assert.equal(await page.locator('#draft-review .applied-edit').count(), 1);
      assert.equal(await page.locator('#draft-review .inline-source').count(), 0);
      await fits();

      if (name === 'korobka.pptx') {
        await page.getByRole('button', {name: 'Документ', exact:true}).click();
        await page.waitForFunction(() => document.querySelector('#document-surface img')?.naturalWidth > 0);
        await fits();
      }
      console.log('example opened and reviewed locally:', name, example.blocks.length, 'blocks');
    }
    if (await page.locator('#mode-models').isEnabled()) {
      await page.locator('#mode-models').check();
      await page.locator('[name=share_document]').check();
    }
    await press('#tab-text');
    assert.equal(await page.locator('#draft').inputValue(), 'Собственный черновик');
    assert.equal(await page.locator('[name=context]').inputValue(), 'Собственный бриф');
    assert.equal(await page.locator('[name=analysis_mode][value=local]').isChecked(), true);
    assert.equal(await page.locator('[name=share_document]').isChecked(), false);
    await page.setViewportSize({width: 1280, height: 900});
    const inserted = new Set(), textLengths = [];
    let lastDraft, markdownCount = 0;
    for (let i = 0; i < 5; i++) {
      await press('#example');
      assert.equal(await page.locator(':focus').getAttribute('id'), 'draft');
      lastDraft = await page.locator('#draft').inputValue();
      assert.equal(inserted.has(lastDraft), false);
      inserted.add(lastDraft);
      if (await page.locator('[name=format]').inputValue() === 'md') {
        assert.match(lastDraft, /^# /);
        assert.match(lastDraft, /^- /m);
        markdownCount++;
      } else {
        textLengths.push(lastDraft.split('\n\n').length);
      }
    }
    assert.equal(markdownCount, 1);
    assert.deepEqual(textLengths.sort(), [1, 1, 2, 3]);
    await press('#example');
    assert.notEqual(await page.locator('#draft').inputValue(), lastDraft);
    await fits();
    assert.equal(reviews.length, 3);
    assert.deepEqual(external, []);
    assert.deepEqual(errors, []);
    console.log('All three examples reviewed live, edits applied in the draft, original download, keyboard, mobile and restored custom draft.');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
