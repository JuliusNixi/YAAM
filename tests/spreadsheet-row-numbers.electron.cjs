const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const XLSX = require('xlsx');
const {app} = require('electron');
const {launch} = require('./code-editor-app.cjs');

const book = XLSX.utils.book_new();
const rows = Array.from({length:1001}, (_, i) => [i + 1]);
const numbers = XLSX.utils.aoa_to_sheet(rows);
numbers['!merges'] = ['A1:D5', 'A100:B102'].map(ref => XLSX.utils.decode_range(ref));
XLSX.utils.book_append_sheet(book, numbers, 'Numbers');
const fixture = launch({theme:'dark', files:{
  'sample.xlsx':fs.readFileSync(path.resolve(__dirname, '../Tests Files YAAM/XLSX.xlsx')),
  'numbers.xls':XLSX.write(book, {type:'buffer', bookType:'biff8'}),
}});

async function measure(label) {
  const box = await fixture.page(`(() => {
    const table = document.querySelector('.document-preview-table');
    const row = table.tBodies[0].rows[table.tBodies[0].rows.length - 1];
    const header = row.cells[0], cell = row.cells[1];
    const range = document.createRange();
    range.selectNodeContents(header);
    const digits = range.getBoundingClientRect(), rect = header.getBoundingClientRect();
    return {label:header.textContent, width:rect.width, cellWidth:cell.getBoundingClientRect().width,
      cornerWidth:table.tHead.rows[0].cells[0].getBoundingClientRect().width,
      fits:range.getClientRects().length === 1 && digits.left >= rect.left && digits.right <= rect.right};
  })()`);
  assert.equal(box.label, label);
  assert.ok(box.width <= 48 && box.fits, 'row header must fit its digits in a compact column: ' + JSON.stringify(box));
  assert.equal(box.cornerWidth, box.width);
  assert.ok(box.cellWidth > box.width);
  return box.width;
}
async function run() {
  await fixture.start();
  for (const [file,label] of [['sample.xlsx','4'], ['numbers.xls','1001']]) {
    const result = await fixture.page(`YAAMDocumentPreview.open(${JSON.stringify(fixture.at(file))})`);
    assert.equal(result.ok, true);
    if (file.endsWith('.xls')) await fixture.page(`(() => {
      const next = document.querySelector('[data-document-preview-action=next-rows]');
      while (!next.disabled) next.click();
    })()`);
    const wide = await measure(label);
    const narrow = await fixture.page(`(() => {
      const dialog = document.getElementById('document-preview');
      dialog.style.width = '440px';
      return dialog.getBoundingClientRect().width;
    })()`);
    assert.ok(narrow <= 440);
    assert.equal(await measure(label), wide);
    if (file.endsWith('.xlsx')) {
      const merged = await fixture.page(`(() => {
        document.querySelectorAll('.document-preview-sheet-tab')[1].click();
        const table = document.querySelector('.document-preview-table');
        const [, title, next] = table.tBodies[0].rows[0].cells;
        const headers = table.tHead.rows[0].cells;
        const rect = title.getBoundingClientRect();
        return {span:title.colSpan, title:title.textContent, align:getComputedStyle(title).textAlign,
          next:next.textContent, left:rect.left === headers[1].getBoundingClientRect().left,
          right:rect.right === headers[5].getBoundingClientRect().left};
      })()`);
      assert.deepEqual(merged, {span:4, title:'Test il ritorno!', align:'center', next:'Banana 🍌', left:true, right:true});
    } else {
      const pages = await fixture.page(`(() => {
        const prev = document.querySelector('[data-document-preview-action=previous-rows]');
        while (!prev.disabled) prev.click();
        const row = i => document.querySelector('.document-preview-table tbody').rows[i];
        const spans = i => [row(i).cells[1].textContent, row(i).cells[1].colSpan, row(i).cells[1].rowSpan];
        const first = spans(99);
        document.querySelector('[data-document-preview-action=next-rows]').click();
        return [first, spans(0), row(1).cells.length];
      })()`);
      assert.deepEqual(pages, [['100', 2, 1], ['100', 2, 2], 3]);
      fixture.native.openResponses.push([fixture.at(file)]);
      const thumbnail = await fixture.page(`(async () => {
        const [attachment] = await YAAM.chooseChatFiles();
        const chip = document.createElement('div'), button = document.createElement('button');
        chip.append(button);
        document.body.append(chip);
        YAAMChatAttachmentPreview.mount(button, attachment);
        await YAAMChatAttachmentPreview.refresh(chip);
        const cell = button.querySelector('td');
        const result = cell && [cell.textContent, cell.colSpan, cell.rowSpan, button.querySelectorAll('td').length];
        chip.remove();
        return result;
      })()`);
      assert.deepEqual(thumbnail, ['1', 3, 4, 1]);
    }
    console.log(file, 'row', label, 'header width', wide, 'px at both dialog sizes');
    await fixture.page("document.getElementById('document-preview').style.width='';YAAMDocumentPreview.close();0");
  }
}
run().then(() => {app.once('quit', () => fixture.cleanup()); app.quit();})
  .catch(error => {console.error(error); app.exit(1);});
