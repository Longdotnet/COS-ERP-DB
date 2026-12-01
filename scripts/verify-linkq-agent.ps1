param([string]$OutDir = '')
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Push-Location -LiteralPath $root
try {
    function Invoke-Npm([string[]]$Arguments) {
        & npm.cmd @Arguments
        if ($LASTEXITCODE -ne 0) { throw "npm $($Arguments -join ' ') failed (exit $LASTEXITCODE)" }
    }
    Invoke-Npm @('run','typecheck')
    $tests = @(
        'test/linkq-mcp-transport.test.ts',
        'test/implementation-contract.test.ts',
        'test/engineering-tool.test.ts',
        'test/engineering-workflow.test.ts',
        'test/engineering-red-team-eval.test.ts',
        'test/session-prompt.test.ts',
        'test/xlsx-workbook.test.ts',
        'test/knowledge.test.ts',
        'test/linkq-engineering-eval.test.ts',
        'test/engineering-worktree-lineage.test.ts',
        'test/engineering-harness.test.ts',
        'test/engineering-impact-review.test.ts',
        'test/engineering-machine-verification.test.ts',
        'test/engineering-performance.test.ts',
        'test/engineering-solution-review.test.ts',
        'test/engineering-learning.test.ts'
    )
    Invoke-Npm (@('exec','--','vitest','run') + $tests + @('--maxWorkers=2'))
    Invoke-Npm @('exec','--','vitest','run','test/packaging.test.ts','-t','retains main-process PDF.js','--maxWorkers=1')
    Invoke-Npm @('run','verify:notices')
    # Do not overwrite the renderer assets of an app that is still running.
    if ($OutDir) {
        Invoke-Npm @('run','build','--','--outDir',$OutDir)
    } else {
        Invoke-Npm @('run','build')
    }
    Write-Host 'LinkQ regression gate passed. Live connector, customer acceptance and installer validation are separate.'
} finally {
    Pop-Location
}
