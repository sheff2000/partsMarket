import XLSX from 'xlsx';
function readCsv(text, delimiter) {
 text=text.replace(/^\uFEFF/,'');
 if (!delimiter) {
  // Detect separators in the first logical record, respecting quoted fields.
  const counts={',':0,';':0,'\t':0};let quoted=false;
  for(let i=0;i<text.length;i++) {const c=text[i];if(c==='"'){if(quoted&&text[i+1]==='"'){i++;continue;}quoted=!quoted;}else if(!quoted){if(c==='\n'||c==='\r')break;if(c in counts)counts[c]++;}}
  delimiter=Object.keys(counts).sort((a,b)=>counts[b]-counts[a])[0];
 }
 const rows=[];let row=[],field='',quoted=false,closed=false;
 const finishField=()=>{row.push(field);field='';closed=false;if(row.length>128)throw Error('Лимит: 128 колонок.');};
 const finishRow=()=>{finishField();rows.push(row);row=[];if(rows.length>150101)throw Error('Лимит: 150000 строк данных.');};
 for(let i=0;i<text.length;i++) {
  const c=text[i];
  if(quoted){if(c==='"'){if(text[i+1]==='"'){field+='"';i++;}else{quoted=false;closed=true;}}else field+=c;}
  else if(c===delimiter)finishField();
  else if(c==='\n'||c==='\r'){if(c==='\r'&&text[i+1]==='\n')i++;finishRow();}
  else if(c==='"'&&!field&&!closed)quoted=true;
  else {if(closed||c==='"')throw Error('Некорректные кавычки CSV.');field+=c;}
  if(field.length>4096)throw Error('Лимит: 4096 символов в ячейке.');
 }
 if(quoted)throw Error('Незакрытые кавычки CSV.');
 if(field||row.length||closed)finishRow();
 const width=rows.find(r=>r.some(v=>v!==''))?.length??0;
 if(rows.some(r=>r.some(v=>v!=='')&&r.length!==width))throw Error('Разное число колонок CSV. Проверьте разделитель и целостность файла.');
 return rows;
}

// Isolated process: no formula evaluation, macros, network or external link resolution.
process.once('message', ({ base64, extension, config, preview }) => {
  try {
    const buffer = Buffer.from(base64, 'base64');
    if (extension === 'xlsx' && buffer.readUInt32LE(0) !== 0x04034b50) throw Error('Ожидается XLSX ZIP.');
    if (extension === 'xls' && buffer.subarray(0,8).toString('hex') !== 'd0cf11e0a1b11ae1') throw Error('Ожидается бинарный XLS.');
    let input = buffer;
    if (extension === 'csv') {
      input = new TextDecoder(config?.encoding === 'windows-1251' ? 'windows-1251' : 'utf-8', { fatal: true }).decode(buffer);
      if (input.includes('\u0000')) throw Error('CSV содержит бинарные данные.');
    }
    const workbook = extension === 'csv' ? {SheetNames:['Sheet1'],Sheets:{Sheet1:XLSX.utils.aoa_to_sheet(readCsv(input,config?.delimiter))}} : XLSX.read(input, { type: typeof input === 'string' ? 'string' : 'buffer', raw: true,
      cellFormula: true, cellHTML: false, cellNF: true, bookVBA: false, bookDeps: false,
      nodim: true, ...(config?.delimiter ? { FS: config.delimiter } : {}) });
    if (!workbook.SheetNames.length || workbook.SheetNames.length > 20) throw Error('Допустимо от 1 до 20 листов.');
    const sheets = [];
    let rows = [], cells = 0, chars = 0;
    for (const name of workbook.SheetNames) {
      const sheet = workbook.Sheets[name];
      const ref = sheet['!fullref'] || sheet['!ref'];
      if (!ref) { sheets.push({name,rows:0,columns:0,sample:[]}); continue; }
      const range = XLSX.utils.decode_range(ref);
      if (range.e.r >= 150001 || range.e.c >= 128) throw Error('Лимит: 150000 строк данных и 128 колонок.');
      const sample = [];
      const selected = !preview && name === config.sheet;
      for (let r=0;r<=range.e.r;r++) {
        if (!selected && r>=8) break;
        const values=[], types=[], formats=[], issues=[];
        for (let col=0;col<=range.e.c;col++) {
          const cell=sheet[XLSX.utils.encode_cell({r,c:col})];
          const v=cell?.v == null ? '' : String(cell.v);
          if (++cells>2500000 || (chars+=v.length)>60000000 || v.length>4096) throw Error('Превышен лимит объёма данных.');
          values.push(v); types.push(cell?.t || ''); formats.push(cell?.w ?? v);
          if (cell?.f || cell?.F) issues.push(col);
          if (cell?.t === 'e') issues.push(col);
        }
        if(r<8) sample.push(formats);
        if (selected && r>=config.header_row && values.some(v=>v!=='')) rows.push({row_number:r+1,raw_fields:values,types,formatted:formats,formula_columns:issues});
      }
      sheets.push({name,rows:range.e.r+1,columns:range.e.c+1,sample});
    }
    if (!preview && !workbook.SheetNames.includes(config.sheet)) throw Error('Лист не найден.');
    process.send({sheets,rows},()=>process.exit(0));
  } catch (error) { process.send({error: error instanceof Error ? error.message : 'Ошибка чтения файла.'},()=>process.exit(0)); }
});
