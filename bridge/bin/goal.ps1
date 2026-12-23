# `goal` for PowerShell, which prefers this file to goal.cmd beside it.
#
# Windows ends a .cmd's arguments at the first line break, so a goal of several
# paragraphs was stored, judged and closed on its first paragraph only.
# goal.cmd stays for cmd.exe, where a line break cannot be typed anyway.

$goalMjs = Join-Path (Split-Path -Parent $PSScriptRoot) "goal.mjs"
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    [Console]::Error.WriteLine("Flash needs Node on PATH to run the goal tooling.")
    exit 4
}

$standard = $PSVersionTable.PSVersion -ge [version]"7.3"
if ($standard) { $PSNativeCommandArgumentPassing = "Standard" }
$words = @(foreach ($word in $args) {
    # An unquoted a,b reaches a script as a list; a program gets it as typed.
    $text = if ($word -is [array]) { $word -join "," } else { "$word" }
    # Before 7.3 PowerShell adds the outer quotes but escapes nothing inside them.
    if (-not $standard) {
        if ($text -eq "") { $text = '""' }
        $text = $text -replace '(\\*)"', '$1$1\"'
        if ($PSVersionTable.PSVersion.Major -lt 6 -and $text -match '\s') { $text = $text -replace '(\\+)$', '$1$1' }
    }
    $text
})

# `goal set <chat> -` reads its text from the pipe. Not New-Object: PowerShell 5.1
# ignores the wrapped encoding that returns and turns every accent into "?".
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
if ($MyInvocation.ExpectingInput) { $input | & node $goalMjs @words } else { & node $goalMjs @words }
exit $LASTEXITCODE
