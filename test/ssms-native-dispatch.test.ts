import { describe, expect, it, vi, beforeEach } from 'vitest';
import type { SsmsNativeReference } from '../src/shared/database.js';
const broker=vi.hoisted(()=>({query:vi.fn()}));
vi.mock('../src/main/database/ssms-native/broker.js',()=>({querySsmsNativeDatabase:broker.query}));
import {querySqlServer,sqlServerDriverConfig,testSqlServerConnection,type SqlServerConnection} from '../src/main/database/sqlserver.js';
const reference:SsmsNativeReference={sourceRelativePath:'Microsoft/SQL Server Management Studio/RegSrvr.xml',sourceSha256:'a'.repeat(64),groupPath:['DatabaseEngineServerGroup'],name:'Fixture',server:'fixture.invalid',authentication:'sql',username:'reader'};
const linked:SqlServerConnection={server:'fixture.invalid',database:'FixtureDB',authentication:{type:'ssms',reference,database:'FixtureDB'}};
const result={columns:[{name:'ok',type:'int',nullable:false}],rows:[{ok:1}],rowCount:1,elapsedMs:2,truncated:false};
beforeEach(()=>{broker.query.mockReset();broker.query.mockResolvedValue(result);});
describe('SSMS native central dispatch',()=>{
 it('uses native provider without mssql or copied credentials, binds parameters and limits',async()=>{const factory=vi.fn(()=>{throw new Error('Unexpected TDS pool');});expect(await querySqlServer(linked,'SELECT @value AS ok',factory,{maxRows:1,maxBytes:1000,parameters:{value:1}})).toEqual(result);expect(factory).not.toHaveBeenCalled();expect(broker.query).toHaveBeenCalledWith(reference,'FixtureDB','SELECT @value AS ok',expect.objectContaining({maxRows:1,maxBytes:1000,parameters:{value:1},signal:expect.any(AbortSignal)}));});
 it('rejects mutation before the provider, and driver config cannot leak to mssql',async()=>{await expect(querySqlServer(linked,'UPDATE dbo.T SET X=1')).rejects.toThrow(/read-only/i);expect(broker.query).not.toHaveBeenCalled();expect(()=>sqlServerDriverConfig(linked)).toThrow(/native local provider/);});
 it('rejects stale scope and missing database',async()=>{await expect(querySqlServer({...linked,server:'other.invalid'},'SELECT 1')).rejects.toThrow(/endpoint changed/);await expect(querySqlServer({...linked,database:''},'SELECT 1')).rejects.toThrow(/database/);await expect(querySqlServer({...linked,database:'OtherDB'},'SELECT 1')).rejects.toThrow(/database changed/);expect(broker.query).not.toHaveBeenCalled();});
 it('uses same native path for connection test',async()=>{expect(await testSqlServerConnection(linked)).toEqual({elapsedMs:2});expect(broker.query).toHaveBeenCalledWith(reference,'FixtureDB','SELECT 1 AS ok',expect.objectContaining({maxRows:1,maxBytes:4096}));});
 it('never retries via mssql on native failure',async()=>{broker.query.mockRejectedValue(new Error('SSMS native provider unavailable'));const factory=vi.fn(()=>{throw new Error('Unexpected TDS pool');});await expect(querySqlServer(linked,'SELECT 1',factory)).rejects.toThrow(/native provider unavailable/);expect(factory).not.toHaveBeenCalled();});
});
