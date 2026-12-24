// サンプルExcelを生成する（生成物は .gitignore 対象。実データではない）
// 使い方: node examples/expense-approval/make-sample-excel.js
const fs = require('fs');
const path = require('path');
const { v1Rows, v2Rows, guideRows, xlsxBuffer } = require('./rules');

for (const [name, rows] of [['expense-approval-v1.xlsx', v1Rows],
  ['expense-approval-v2.xlsx', v2Rows], ['expense-approval-guide.xlsx', guideRows]]) {
  const file = path.join(__dirname, name);
  fs.writeFileSync(file, xlsxBuffer(rows));
  console.log('wrote', file, fs.statSync(file).size, 'bytes');
}
