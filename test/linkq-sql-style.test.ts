import { expect, it } from 'vitest';
import { namedSqlConstraints, sqlText } from '../src/cos-erp-db/engineering/linkq-sql-style.js';

it('identifies persistent named table constraints with line numbers and skips comments, literals and temp tables', () => {
  const sql = [
    '-- CREATE TABLE x (Id int CONSTRAINT Fake PRIMARY KEY);',
    "SELECT 'CREATE TABLE x (Id int CONSTRAINT Fake PRIMARY KEY)';",
    '/* outer /* nested */ CREATE TABLE x (Id int CONSTRAINT Fake PRIMARY KEY); */',
    'CREATE TABLE #work (Id int CONSTRAINT temp_pk PRIMARY KEY);',
    'CREATE TABLE [dbo].[L14DMCONGDOAN] (Id int, CONSTRAINT [PK_L14DMCONGDOAN] PRIMARY KEY (Id));',
    'GO',
    'ALTER TABLE "dbo"."L81DMMAY" ADD Ma_Cong_Doan varchar(20) CONSTRAINT "DF_MAY" DEFAULT(0);',
    'CREATE TABLE dbo.Unnamed (Id int PRIMARY KEY, Qty int DEFAULT(0));'
  ].join('\n');
  expect(namedSqlConstraints(sql)).toEqual([
    { schema: 'dbo', table: 'L14DMCONGDOAN', name: 'PK_L14DMCONGDOAN', type: 'PK', line: 5 },
    { schema: 'dbo', table: 'L81DMMAY', name: 'DF_MAY', type: 'D', line: 7 }
  ]);
  expect(namedSqlConstraints(sqlText(Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(sql, 'utf16le')])))).toEqual(namedSqlConstraints(sql));
  expect(namedSqlConstraints(sqlText(Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(sql, 'utf16le').swap16()])))).toEqual(namedSqlConstraints(sql));
});

it('does not attribute database-qualified names to a local table', () => {
  expect(namedSqlConstraints('ALTER TABLE OtherDb.dbo.T ADD Id int CONSTRAINT DF_T DEFAULT(0);')).toEqual([
    { schema: '', table: '', name: 'DF_T', type: 'D', line: 1 }
  ]);
});
