param([string]$Mode = "exit", [int]$Runs = 10)
$codes = @()
for ($i = 0; $i -lt $Runs; $i++) {
  node "$PSScriptRoot\_audit_exit_assert.mjs" $Mode 2>$null | Out-Null
  $codes += $LASTEXITCODE
}
"$Mode runs=$Runs codes=" + ($codes -join ",")
