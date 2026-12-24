// 経費承認の例（架空データ）。Excelバイナリはリポジトリに入れず、
// ここにある行データから生成する（make-sample-excel.js / demo.js / テストが共用）
// v1: 通常版 / v2: 閾値を変えた版（版管理の確認用）/ guide: 日本語表記の記入例
const header = ['in:amount', 'in:category', 'out:approved', 'out:approver', 'out:reason'];

const v1Rows = [
  header,
  ['< 10000', '', true, 'self', '1万円未満のため自己承認'],
  ['10000..50000', 'travel', true, 'manager', '1万円以上5万円以下の出張費のため課長承認'],
  ['10000..50000', 'meal, supplies', true, 'manager', '1万円以上5万円以下の経費のため課長承認'],
  ['> 50000', '', true, 'director', '5万円超のため部長承認'],
];

// v2: 自己承認の上限を2万円に引き上げ（業務ルール変更の想定）
const v2Rows = [
  header,
  ['< 20000', '', true, 'self', '2万円未満のため自己承認（改定）'],
  ['20000..50000', 'travel', true, 'manager', '2万円以上5万円以下の出張費のため課長承認'],
  ['20000..50000', 'meal, supplies', true, 'manager', '2万円以上5万円以下の経費のため課長承認'],
  ['> 50000', '', true, 'director', '5万円超のため部長承認'],
];

// 業務担当者が日本語で書く記入例
const guideRows = [
  ['in:amount', 'in:category', 'out:approver', 'out:reason'],
  ['（指定なし）', '接待交際費', '部長承認', '接待交際費は金額によらず部長承認'],
  ['1万円未満', '交通費、消耗品費、会議費', '上長承認で可', '1万円未満のため上長承認'],
  ['1万円以上5万円未満', '交通費、消耗品費、会議費', '課長承認', '1万円以上5万円未満のため課長承認'],
  ['5万円以上', '交通費、消耗品費、会議費', '部長承認', '5万円以上のため部長承認'],
];

function xlsxBuffer(rows) {
  const XLSX = require('xlsx');
  const ws = XLSX.utils.aoa_to_sheet(rows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '経費承認ルール');
  return XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
}

module.exports = { v1Rows, v2Rows, guideRows, xlsxBuffer };
