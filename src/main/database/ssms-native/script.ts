// Fixed local helper. Requests contain only registration metadata and bounded read-only SQL.
export const SSMS_NATIVE_SCRIPT = String.raw` 
$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
$WarningPreference='SilentlyContinue'
$code='DATABASE_SSMS_NATIVE_UNAVAILABLE'
$utf8=[Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding=$utf8
$inputReader=[IO.StreamReader]::new([Console]::OpenStandardInput(),$utf8)
$conn=$null;$cmd=$null;$reader=$null;$cts=$null
function CheckHash {
  $actual=(Get-FileHash -LiteralPath $req.sourcePath -Algorithm SHA256).Hash
  if ($actual -ine $req.reference.sourceSha256) { throw 'changed' }
}
function WaitTask($task) {
  while (!$task.IsCompleted) {
    if ($cancelRead.IsCompleted -or $cts.IsCancellationRequested) {
      if ($cmd) { try {$cmd.Cancel()} catch {} }
      $cts.Cancel()
      throw 'cancelled'
    }
    Start-Sleep -Milliseconds 50
  }
  $value=$task.GetAwaiter().GetResult()
  if ($value -is [System.Data.Common.DbDataReader]) { return ,$value }
  return $value
}
function AssertSelect([string]$sql) {
  $errors=$null
  $parser=[Microsoft.SqlServer.TransactSql.ScriptDom.TSql150Parser]::new($true)
  $tree=$parser.Parse([IO.StringReader]::new($sql),[ref]$errors)
  if ($errors.Count -ne 0 -or $tree.Batches.Count -ne 1 -or $tree.Batches[0].Statements.Count -ne 1 -or
    $tree.Batches[0].Statements[0].GetType().Name -ne 'SelectStatement') { throw 'guard' }
  $tokens=@($tree.ScriptTokenStream | Where-Object {$_.TokenType.ToString() -notin @('WhiteSpace','SingleLineComment','MultilineComment','EndOfFile')})
  for ($i=0;$i -lt $tokens.Count;$i++) {
    $t=$tokens[$i].Text
    if ($t.ToUpperInvariant() -in @('INTO','OPENROWSET','OPENQUERY','OPENDATASOURCE','UPDLOCK','XLOCK','HOLDLOCK','TABLOCKX','GO','NEXT','EXEC','EXECUTE')) {throw 'guard'}
    if ($t -eq '.' -and (($i+1 -lt $tokens.Count -and $tokens[$i+1].Text -eq '.') -or ($i+2 -lt $tokens.Count -and $tokens[$i+2].Text -eq '.'))) {throw 'guard'}
  }
}
function Endpoint([string]$s) {
  $s=$s.Trim() -replace '^tcp:',''
  $port=$null;$instance=$null
  if ($s -match '^(.*),([0-9]+)$') {$s=$Matches[1];$port=[int]$Matches[2]}
  if ($s -match '^(.*?)\\([^\\]+)$') {$s=$Matches[1];$instance=$Matches[2]}
  if ($s.StartsWith('[') -and $s.EndsWith(']')) {$s=$s.Substring(1,$s.Length-2)}
  return ,@($s,$instance,$port)
}
try {
  $req=$inputReader.ReadLine() | ConvertFrom-Json
  $cancelRead=$inputReader.ReadLineAsync()
  $cts=[Threading.CancellationTokenSource]::new()
  $cts.CancelAfter(18000)
  $ide='C:\Program Files (x86)\Microsoft SQL Server Management Studio 18\Common7\IDE'
  foreach ($name in @('Microsoft.SqlServer.ConnectionInfo.dll','Microsoft.SqlServer.Management.Sdk.Sfc.dll','Microsoft.SqlServer.Management.RegisteredServers.dll')) {
    $dll=Join-Path $ide $name
    if (!(Test-Path -LiteralPath $dll -PathType Leaf) -or (Get-Item -LiteralPath $dll).VersionInfo.FileVersion -ne '16.100.47008.0') {throw 'assembly'}
    if ((Get-AuthenticodeSignature -LiteralPath $dll).Status -ne 'Valid') {throw 'signature'}
    [void][Reflection.Assembly]::LoadFrom($dll)
  }
  if ($req.operation -eq 'query') {
    $code='DATABASE_SSMS_NATIVE_SQL_GUARD_UNAVAILABLE'
    $dll=Join-Path $ide 'Extensions\Application\Microsoft.SqlServer.TransactSql.ScriptDom.dll'
    if ((Get-AuthenticodeSignature -LiteralPath $dll).Status -ne 'Valid') {throw 'signature'}
    [void][Reflection.Assembly]::LoadFrom($dll)
    AssertSelect $req.sql
  }
  $code='DATABASE_SSMS_REFERENCE_CHANGED'
  CheckHash
  $store=[Microsoft.SqlServer.Management.RegisteredServers.RegisteredServersStore]::InitializeLocalRegisteredServersStore($req.sourcePath)
  if ($req.reference.groupPath.Count -lt 1 -or $req.reference.groupPath[0] -cne 'DatabaseEngineServerGroup') {throw 'root'}
  $roots=@($store.ServerGroups | Where-Object {$_.Name -ceq 'DatabaseEngineServerGroup'})
  if ($roots.Count -ne 1) {throw 'root'}
  $group=$roots[0]
  foreach ($part in @($req.reference.groupPath | Select-Object -Skip 1)) {
    $matches=@($group.ServerGroups | Where-Object {$_.Name -ceq $part})
    if ($matches.Count -ne 1) {throw 'group'}
    $group=$matches[0]
  }
  $matches=@($group.RegisteredServers | Where-Object {$_.Name -ceq $req.reference.name})
  if ($matches.Count -ne 1) {throw 'registration'}
  $reg=$matches[0]
  $ep=Endpoint $reg.ServerName
  if ($ep[0] -ine $req.reference.server -or $ep[1] -ine $req.reference.instanceName -or $ep[2] -ne $req.reference.port) {throw 'endpoint'}
  $code='DATABASE_SSMS_SAVED_AUTH_UNAVAILABLE'
  if ($req.reference.authentication -eq 'sql' -and $reg.CredentialPersistenceType.ToString() -ne 'PersistLoginNameAndPassword') {throw 'unsaved'}
  $native=$reg.GetConnectionObject()
  if ($native -isnot [Microsoft.SqlServer.Management.Common.ServerConnection]) {throw 'native'}
  $conn=$native.SqlConnectionObject
  if ($conn -isnot [System.Data.SqlClient.SqlConnection] -or $conn.State.ToString() -ne 'Closed') {throw 'native'}
  if (($req.reference.authentication -eq 'windows') -ne $native.LoginSecure) {throw 'auth'}
  if ($req.reference.authentication -eq 'sql' -and $native.Login -cne $req.reference.username) {throw 'login'}
  $code='DATABASE_SSMS_REFERENCE_CHANGED'
  # SMO 16 typed TLS getters do not reflect the registered connection in this build.
  # The exact hashed registration owns the TLS policy; do not read or reconstruct its connection string.
  CheckHash
  if ($req.operation -eq 'validate') { $result=@{ok=$true} } else {
    $code='DATABASE_SSMS_NATIVE_QUERY_FAILED'
    $watch=[Diagnostics.Stopwatch]::StartNew()
    WaitTask ($conn.OpenAsync($cts.Token))
    if ($req.operation -eq 'query') {
      $conn.ChangeDatabase([string]$req.database)
      $cmd=$conn.CreateCommand()
      $cmd.CommandTimeout=10
      $cmd.CommandText='SELECT DB_NAME()'
      $actual=WaitTask ($cmd.ExecuteScalarAsync($cts.Token))
      $cmd.Dispose();$cmd=$null
      if ($actual -cne $req.database) {throw 'database'}
    }
    $cmd=$conn.CreateCommand();$cmd.CommandTimeout=10
    if ($req.operation -eq 'list') {
      $cmd.CommandText='SELECT TOP (257) name FROM sys.databases WHERE database_id > 4 AND state = 0 AND HAS_DBACCESS(name) = 1 ORDER BY name, database_id'
    } elseif ($req.operation -eq 'query') {
      $cmd.CommandText=$req.sql
      foreach ($p in $req.parameters.PSObject.Properties) {
        $value=$p.Value
        if ($null -eq $value) {$value=[DBNull]::Value}
        [void]$cmd.Parameters.AddWithValue('@'+$p.Name,$value)
      }
    } else {throw 'operation'}
    $reader=WaitTask ($cmd.ExecuteReaderAsync([Data.CommandBehavior]::SequentialAccess,$cts.Token))
    $truncated=$false
    if ($req.operation -eq 'list') {
      $names=[Collections.Generic.List[string]]::new()
      while (WaitTask ($reader.ReadAsync($cts.Token))) {if ($names.Count -ge 256) {$truncated=$true;break}; $names.Add($reader.GetString(0))}
      $result=@{ok=$true;databases=@($names.ToArray());truncated=$truncated;elapsedMs=$watch.ElapsedMilliseconds}
    } else {
      $columns=[Collections.Generic.List[object]]::new()
      $rows=[Collections.Generic.List[object]]::new()
      if ($reader.FieldCount -gt 256) {throw 'columns'}
      $schema=$reader.GetSchemaTable()
      for ($i=0;$i -lt $reader.FieldCount;$i++) {
        $n=$reader.GetName($i)
        if (!$n -or @($columns | Where-Object {$_.name -ieq $n}).Count -gt 0) {throw 'columns'}
        $columns.Add(@{name=$n;type=$reader.GetDataTypeName($i);nullable=[bool]$schema.Rows[$i].AllowDBNull})
      }
      $bytes=0
      while (WaitTask ($reader.ReadAsync($cts.Token))) {
        if ($rows.Count -ge $req.maxRows) {$truncated=$true;break}
        $row=[ordered]@{}
        $rowBytes=0
        for ($i=0;$i -lt $reader.FieldCount;$i++) {
          $v=$null
          if (!$reader.IsDBNull($i)) {
            $type=$reader.GetFieldType($i)
            if ($type -eq [string]) {
              $len=$reader.GetChars($i,0,$null,0,0)
              if ($len -gt 262144 -or ($bytes+$rowBytes+$len*4) -gt $req.maxBytes) {$truncated=$true;break}
              $buf=[char[]]::new([int]$len)
              [void]$reader.GetChars($i,0,$buf,0,[int]$len);$v=[string]::new($buf)
            } elseif ($type -eq [byte[]]) {
              $len=$reader.GetBytes($i,0,$null,0,0)
              if ($len -gt 262144 -or ($bytes+$rowBytes+$len*2) -gt $req.maxBytes) {$truncated=$true;break}
              $buf=[byte[]]::new([int]$len)
              [void]$reader.GetBytes($i,0,$buf,0,[int]$len);$v=[Convert]::ToBase64String($buf)
            } elseif ($type.IsPrimitive -or $type -in @([decimal],[DateTime],[DateTimeOffset],[Guid],[TimeSpan])) {
              $v=$reader.GetValue($i)
              if ($type -in @([DateTime],[DateTimeOffset],[Guid],[TimeSpan])) {$v=$v.ToString()}
            } else {throw 'type'}
          }
          $row[$columns[$i].name]=$v
          $rowBytes+=$utf8.GetByteCount((ConvertTo-Json -InputObject $v -Compress -Depth 2))+($columns[$i].name.Length*4)+8
          if (($bytes+$rowBytes) -gt $req.maxBytes) {$truncated=$true;break}
        }
        if ($truncated) {break}
        $bytes+=$utf8.GetByteCount((ConvertTo-Json -InputObject $row -Compress -Depth 4))
        if ($bytes -gt $req.maxBytes) {$truncated=$true;break}
        $rows.Add($row)
      }
      $result=@{ok=$true;columns=@($columns.ToArray());rows=@($rows.ToArray());rowCount=$rows.Count;truncated=$truncated;elapsedMs=$watch.ElapsedMilliseconds}
    }
    $code='DATABASE_SSMS_REFERENCE_CHANGED'
    CheckHash
  }
} catch { $result=@{ok=$false;code=$code} }
finally {
  if ($reader) {try {$reader.Dispose()} catch {}}
  if ($cmd) {try {$cmd.Dispose()} catch {}}
  if ($conn) {try {$conn.Close();[Data.SqlClient.SqlConnection]::ClearPool($conn);$conn.Dispose()} catch {}}
  if ($cts) {$cts.Dispose()}
}
[Console]::WriteLine((ConvertTo-Json -InputObject $result -Compress -Depth 8))
`;
