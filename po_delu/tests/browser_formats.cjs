const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const fs = require('fs'), assert = require('assert').strict;
const os = require('node:os'), path = require('node:path'), child = require('node:child_process');
const base=process.env.EDITOR_TEST_URL || 'http://127.0.0.1:8000', dir=fs.mkdtempSync(path.join(os.tmpdir(),'po-delu-browser-')), text='В рамках мероприятия будет осуществляться проведение демонстрации станка.';
(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH || undefined,args:['--no-sandbox']});
  try {
  const context=await browser.newContext({viewport:{width:1360,height:940}});
  const page=await context.newPage(), errors=[], accepted=[];
  page.setDefaultTimeout(40000);
  page.on('pageerror',e=>errors.push(e.message));
  const click=text=>page.getByRole('button',{name:text,exact:true}).click();
  async function review(){
    const mode = page.locator('[name=analysis_mode][value=local]');
    const guarded = await mode.isVisible() && await mode.isEnabled();
    if (process.env.EDITOR_TEST_REQUIRE_LOCAL === '1') {
      assert.ok(guarded, 'Local-only smoke requires the visible document consent control');
      assert.equal(await mode.isChecked(), true);
      assert.equal(await page.locator('[name=share_document]').isChecked(), false);
    }
    const [response] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === '/review'),
      click('Найти шаблонные формулировки')
    ]);
    const job = await response.json();
    assert.ok(response.ok(), job.detail);
    if (guarded) {
      assert.equal(job.detector, 'offline');
      assert.equal(job.document_model_consent, false);
      assert.equal(job.stages.length, 0);
    }
    if (['.html', '.docx', '.pptx', '.pdf'].includes(job.ext)) {
      await page.locator('#show-review-text[aria-pressed="true"]').waitFor();
    }
    await page.locator('#draft-review').waitFor();
  }
  async function approve(label) {
    const accept = page.getByRole('checkbox', {name:'Принять правки'});
    const save = page.getByRole('button', {name:label, exact:true});
    await accept.waitFor();
    assert.equal(await accept.isChecked(), false);
    assert.equal(await save.isEnabled(), false);
    await accept.check();
    await page.waitForFunction(() => !document.querySelector('#save-draft').disabled);
  }
  async function download(label){
    const [file]=await Promise.all([page.waitForEvent('download'),click(label)]);
    return fs.readFileSync(await file.path());
  }
  child.execFileSync(process.env.TEST_PYTHON || 'python3', ['-c',
    "from pathlib import Path;import sys;sys.path.insert(0,'tests');from test_core import sample;files=['.txt','.md','.docx','.pptx','.pdf'];p=Path(sys.argv[1]);[(p/('source'+e)).write_bytes(sample(e)) for e in files]",dir],
    {cwd:path.resolve(__dirname,'..'),env:process.env});
  const html='<!doctype html>\r\n<!-- рукопись -->\r\n<style>p { color: rgb(20, 40, 80) }</style><script>window.RUN_MARKER = true</script><p>Документ &amp; '+text+' &#33;</p>\r\n';
  fs.writeFileSync(dir+'/source.html',html);
  for (const ext of ['txt','md','html','docx','pptx','pdf']){
    await page.goto(base);
    await page.locator('input[type=file]').setInputFiles(dir+'/source.'+ext);
    const paged = ['docx','pptx','pdf'].includes(ext);
    const image = page.locator('#document-surface img');
    const frame = page.frameLocator('#document-surface iframe');
    let originalPage;
    if (paged) {
      await page.waitForFunction(() => document.querySelector('#document-surface img')?.naturalWidth > 0);
      originalPage = await image.getAttribute('src');
    } else if (ext === 'html') {
      await frame.locator('p').waitFor();
      assert.match(await frame.locator('p').textContent(), /будет осуществляться/);
      assert.equal(await frame.locator('p').evaluate(node => getComputedStyle(node).color), 'rgb(20, 40, 80)');
      assert.equal(await frame.locator('script').count(), 0);
    }
    await review();
    const pair = page.locator('#draft-review .inline-pair');
    await pair.waitFor();
    assert.deepEqual(await pair.locator('.inline-source mark').allTextContents(), [text]);
    const after = await pair.locator('.inline-proposal mark').textContent();
    assert.equal(after, 'На мероприятии покажут станок.');
    accepted.push({ext, block:await pair.getAttribute('data-block-id'), after:
      ext === 'html' ? 'Документ & ' + after + ' !' : after});
    await page.getByText('Исходный файл и отчёты', {exact:true}).click();
    assert.deepEqual(await download('Скачать исходный файл'),fs.readFileSync(dir+'/source.'+ext));
    assert.equal(await page.evaluate(()=>window.RUN_MARKER),undefined);
    await approve('Скачать файл');
    if (paged || ext === 'html') {
      await click('Документ');
      if (paged) {
        await page.waitForFunction(original => {
          const img = document.querySelector('#document-surface img');
          return img?.naturalWidth > 0 && !img.src.endsWith(original);
        }, originalPage);
      } else {
        await frame.getByText('Документ & На мероприятии покажут станок. !', {exact:true}).waitFor();
      }
    }
    const bytes=await download('Скачать файл');
    fs.writeFileSync(dir+'/accepted.'+ext,bytes);
    if(ext==='html')assert.equal(bytes.toString('utf8'),html.replace(text,'На мероприятии покажут станок.'));
    console.log('browser accepted',ext,bytes.length);
  }
  await page.goto(base);
  await page.locator('input[type=file]').setInputFiles(
    path.resolve(__dirname, '../../docs/readme/pdf-scan.pdf')
  );
  await page.waitForFunction(() => document.querySelector('#document-surface img')?.naturalWidth > 0);
  assert.match(await page.locator('#pdf-text-status').textContent(), /нет текстового слоя.*OCR/);
  await click('Найти шаблонные формулировки');
  assert.match(await page.locator('#review-status').textContent(), /нет текстового слоя.*OCR/);
  assert.equal(await page.getByRole('checkbox', {name:'Принять правки'}).count(), 0);
  await page.locator('input[type=file]').setInputFiles(dir+'/source.pdf');
  await page.getByText('Текстовый слой найден. PDF готов к проверке.', {exact:true}).waitFor();

  const checkNativeCopies = [
    'from pathlib import Path',
    'import json, sys',
    'from formats import load',
    'folder = Path(sys.argv[1])',
    'for item in json.loads(sys.argv[2]):',
    '    ext = item["ext"]',
    '    original = folder / ("source." + ext)',
    '    native = folder / ("accepted." + ext)',
    '    old = load(original.name, original.read_bytes())[1]',
    '    new = load(native.name, native.read_bytes())[1]',
    '    expected = [item["after"] if b["id"] == item["block"] else b["text"] for b in old]',
    '    assert [b["text"] for b in new] == expected, (ext, "native blocks differ from accepted diff")',
  ].join('\n');
  child.execFileSync(process.env.TEST_PYTHON || 'python3', ['-c',checkNativeCopies,dir,JSON.stringify(accepted)],
    {cwd:path.resolve(__dirname,'..'),env:process.env});
  console.log('all native downloads contain the accepted text and retain neighboring blocks');
  await page.goto(base);
  await click('Личная память');
  await page.locator('#rule-form [name=before]').fill('первый экран');
  await page.locator('#rule-form [name=after]').fill('обзор');
  await page.locator('#rule-form [name=note]').fill('Название страницы справки');
  await click('Сохранить запись');await page.getByText('Запись сохранена.').waitFor();
  await click('Закрыть');
  await page.locator('#draft').fill('Откройте первый экран.');
  await review();
  await approve('Скачать текст');
  assert.equal((await download('Скачать текст')).toString('utf8'),'Откройте обзор.');
  const second=await browser.newContext(); const outsider=await second.newPage();
  await outsider.goto(base);await outsider.getByRole('button',{name:'Личная память'}).click();
  await outsider.getByText('Личных правил пока нет.').waitFor();
  await page.reload();await click('Личная память');await page.getByText('первый экран',{exact:true}).waitFor();
  await click('Удалить');await page.getByText('Личных правил пока нет.').waitFor();
  await page.goto(base);
  const draft = 'В связи с тем обстоятельством, что зал занят, перенесём встречу. В течение периода времени, указанного в расписании, будет дежурить администратор.\n\n' + text;
  await page.locator('#draft').fill(draft);
  await review();
  const pairs = page.locator('#draft-review .inline-pair');
  await page.waitForFunction(() => document.querySelectorAll('#draft-review .inline-pair').length === 3);
  const nextFinding = page.getByRole('button', {name:'Следующее выделение'});
  const prevFinding = page.getByRole('button', {name:'Предыдущее выделение'});
  await nextFinding.press('Enter');
  assert.equal(await page.locator('#review-position').textContent(), '1 из 3');
  await nextFinding.click();
  assert.equal(await page.locator('#review-position').textContent(), '2 из 3');
  assert.equal(await pairs.nth(1).locator('.inline-source.is-current').count(), 1);
  await prevFinding.click();
  assert.equal(await pairs.first().locator('.inline-source.is-current').count(), 1);
  const first = pairs.first(), source = first.locator('.inline-source'), yellow = source.locator('mark');
  const keep = first.getByRole('button', {name:'Оставить как есть'});
  const undo = first.getByRole('button', {name:'Вернуть предложенную правку'});
  const green = first.locator('.inline-proposal');
  assert.equal(await yellow.textContent(), 'В связи с тем обстоятельством, что');
  assert.equal(await keep.isVisible(), false);
  await yellow.hover();
  assert.equal(await undo.isEnabled(), false);
  await keep.hover();
  assert.match(await keep.evaluate(node => getComputedStyle(node, '::after').content), /Оставить как есть/);
  await keep.click();
  assert.equal(await green.isVisible(), false);
  assert.equal(await yellow.isVisible(), true);
  assert.equal(await keep.isEnabled(), false);
  await undo.click();
  assert.equal(await green.isVisible(), true);
  await keep.click();
  await approve('Скачать текст');
  assert.equal(await page.locator('#draft-review .inline-source mark').count(), 0);
  assert.deepEqual(await page.locator('#draft-review .applied-edit').allTextContents(),
    ['В течение периода', 'На мероприятии покажут станок.']);
  const edited = (await download('Скачать текст')).toString('utf8').replace(/\r\n/g,'\n');
  assert.equal(edited, draft.replace('В течение периода времени','В течение периода')
    .replace(text,'На мероприятии покажут станок.'));
  assert.equal((await page.locator('#draft-review').innerText()).replace(/\s+/g, ' ').trim(),
    edited.replace(/\s+/g, ' ').trim());
  await page.getByRole('checkbox', {name:'Принять правки'}).uncheck();
  assert.equal(await page.locator('#draft-review .applied-edit').count(), 0);
  assert.equal(await green.isVisible(), false);
  await yellow.hover();
  await undo.click();
  assert.equal(await page.getByRole('checkbox', {name:'Принять правки'}).isChecked(), false);
  assert.equal(await page.locator('#save-draft').isEnabled(), false);
  const notes = page.locator('.review-details');
  assert.equal(await notes.evaluate(element => element.open), false);
  await notes.locator('summary').first().click();
  const note = notes.locator('.finding-note').first();
  assert.equal(await note.evaluate(element => element.open), false);
  await note.locator('summary').first().click();
  assert.ok(await note.getByRole('heading', {name:'Почему отмечено'}).isVisible());
  assert.ok(await note.getByRole('heading', {name:'О предложенной замене'}).isVisible());
  assert.equal(await note.locator('.note-replacement').textContent(), 'В связи с тем, что');
  assert.equal(await notes.locator('.finding-note').count(), 3);
  await click('Редактировать текст');
  assert.equal(await page.locator('#draft').inputValue(), draft);
  assert.equal(await page.locator('#draft-review').isVisible(), false);
  console.log('inline controls, individual partial-paragraph export, approval reset and collapsed notes');
  console.log('memory persisted across reload, isolated browser, opt-in replacement, deletion');
  assert.deepEqual(errors,[]);
  } finally{await browser.close(); fs.rmSync(dir,{recursive:true,force:true});}
})().catch(e=>{console.error(e);process.exit(1)});
