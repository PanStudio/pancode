# PanCode installer for Windows: one verified archive holding PanCode and the
# Node.js it runs on, unpacked in your user profile, with no administrator
# rights and no system Node.
#
#   irm https://pancode.dev/install.ps1 | iex
#   & ([scriptblock]::Create((irm https://pancode.dev/install.ps1))) -Version 0.9.0
#   powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 -Bundle .\pancode-0.9.0-win-x64.tar.gz
#
# -Bundle (or PANCODE_BUNDLE) installs that archive and makes no network call:
# SDK components configured connections need are not restored (-IncludeClaudeSdk
# is refused), and any sibling desktop component archive verified by SHA256SUMS
# or a .sha256 sidecar next to the bundle is installed.
#
# The Windows counterpart of scripts/install.sh, with the same layout so
# `pancode doctor`, `upgrade` and `uninstall` read both the same way:
#   <InstallDir>\versions\<version>\node.exe
#   <InstallDir>\versions\<version>\lib\node_modules\pancode
#   <InstallDir>\install.json
#   <BinDir>\pancode.exe and pancode.launch
# The launcher is a small native exe (assets\windows-launcher) that starts the
# bundled Node with your arguments unchanged; a .cmd would pass them through
# cmd.exe, which expands %NAME% in them.
# It reads the channel's version from pancode.dev and that release's
# SHA256SUMS from GitHub, downloads the win-x64 or win-arm64 bundle, verifies
# its SHA-256, and adds the launcher to the user PATH and the current
# PowerShell session on interactive installs by default. Use -NoModifyPath
# (or PANCODE_MODIFY_PATH=0) to opt out; non-interactive installs keep PATH
# unchanged unless -ModifyPath (or PANCODE_MODIFY_PATH=1).
# PANCODE_RELEASE_MIRROR names a mirror laid out as
# <base>/channel/<latest|beta> and <base>/v<version>/<release asset>.
#
# Everything runs inside Install-Pancode, called on the last line, so a
# truncated download fails to parse and runs nothing.
[CmdletBinding()]
param(
	[string]$Version = $env:PANCODE_VERSION,
	[string]$Channel = $(if ($env:PANCODE_CHANNEL) { $env:PANCODE_CHANNEL } else { "latest" }),
	[string]$Bundle = $env:PANCODE_BUNDLE,
	[string]$InstallDir = $env:PANCODE_INSTALL_DIR,
	[string]$BinDir = $env:PANCODE_BIN_DIR,
	[switch]$IncludeClaudeSdk,
	[switch]$ModifyPath,
	[switch]$NoModifyPath,
	[switch]$NoAutoUpdate,
	[switch]$AutoUpdate,
	[switch]$Rollback,
	[switch]$PantermOnly,
	[switch]$LeavePrerelease,
	[switch]$NoPostInstall,
	[switch]$Gui,
	[switch]$NoGui,
	[switch]$Yes,
	[switch]$Force,
	[switch]$DryRun
)

function Install-Pancode {
	param($Options)
	$ErrorActionPreference = "Stop"
	$ProgressPreference = "SilentlyContinue"
	# Windows PowerShell 5.1 defaults to TLS 1.0, which GitHub refuses.
	[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

	$PackageName = "@panstudio/pancode"
	$LauncherMark = "# pancode-installer launcher"
	$mirror = if ($env:PANCODE_RELEASE_MIRROR) { $env:PANCODE_RELEASE_MIRROR.TrimEnd("/") } else { "" }
	$ReleaseBase = if ($mirror) { $mirror } else { "https://github.com/PanStudio/pancode/releases/download" }
	$ChannelBase = if ($mirror) { "$mirror/channel" } else { "https://pancode.dev/channel" }

	function Say([string]$Text) { Write-Host "[install] $Text" }
	function Ok([string]$Text) { Write-Host "[install] ok: $Text" }
	function Warn([string]$Text) { Write-Warning $Text }
	# Optional-setup notices stay non-fatal even when the caller ran with -WarningAction Stop.
	function WarnOptional([string]$Text) {
		try {
			Write-Warning $Text -WarningAction Continue
		} catch {
			Write-Host "[install] warning: $Text"
		}
	}
	function Get-JsonProp($Obj, [string]$Name) {
		if ($null -eq $Obj) { return $null }
		$prop = $Obj.PSObject.Properties[$Name]
		if ($null -eq $prop) { return $null }
		return $prop.Value
	}
	function Fail([string]$Text) { throw "[install] error: $Text" }

	# Windows refuses to rename a directory while Defender or a just-exited node.exe holds a transient handle inside it.
	# Use [System.IO.Directory]::Move rather than Move-Item: PowerShell 5.1 Move-Item falls back to copy-and-delete on
	# access denied, leaving a partial destination directory that blocks retries with ERROR_ALREADY_EXISTS.
	function Move-DirectoryWithRetry([string]$Source, [string]$Destination) {
		$delaysMs = @(100, 200, 400, 800, 1000, 1500, 2000, 2000, 2000)
		for ($attempt = 0; ; $attempt++) {
			try {
				[System.IO.Directory]::Move($Source, $Destination)
				return
			} catch {
				$ex = if ($_.Exception.InnerException) { $_.Exception.InnerException } else { $_.Exception }
				$transient = ($ex -is [System.UnauthorizedAccessException]) -or (
					($ex -is [System.IO.IOException]) -and ($ex.HResult -in @(-2147024864, -2147024863, -2147024891))
				)
				if (-not $transient -or $attempt -ge $delaysMs.Length) { throw }
				Start-Sleep -Milliseconds $delaysMs[$attempt]
			}
		}
	}

	# file:// URLs are copied, so an airgapped mirror on a shared filesystem needs no web server.
	function Get-File([string]$Url, [string]$Out) {
		if ($Url.StartsWith("file://")) {
			$local = ([uri]$Url).LocalPath
			if (-not (Test-Path -LiteralPath $local)) { throw [IO.FileNotFoundException]::new("not found", $local) }
			Copy-Item -LiteralPath $local -Destination $Out
			return
		}
		Invoke-WebRequest -UseBasicParsing -Uri $Url -OutFile $Out
	}
	# Why a download failed: "not found" when the server or mirror has no such file (HTTP 404), else the reason
	# the downloader gave, as install.sh reports it.
	function Get-DownloadFailure($Record) {
		$e = $Record.Exception
		$code = 0
		try { if ($e.Response) { $code = [int]$e.Response.StatusCode } } catch { $code = 0 }
		if ($code -eq 404 -or $e -is [IO.FileNotFoundException]) { return "not found" }
		return ([string]$e.Message).Trim()
	}

	# Run a native command directly via .NET Process so PowerShell 5.1 does not wrap stderr lines
	# in formatted ErrorRecord blocks ("At line:... NativeCommandError") when capturing them.
	function Invoke-NativeCapture([string]$FilePath, [string[]]$ArgumentList) {
		$quote = {
			param([string]$a)
			if ($a -eq "") { return '""' }
			if ($a -notmatch '[\s"]') { return $a }
			'"' + (($a -replace '(\\*)"', '$1$1\"') -replace '(\\+)$', '$1$1') + '"'
		}
		$p = New-Object System.Diagnostics.Process
		try {
			$p.StartInfo.FileName = $FilePath
			$p.StartInfo.Arguments = (@($ArgumentList | ForEach-Object { & $quote $_ }) -join " ")
			$p.StartInfo.UseShellExecute = $false
			$p.StartInfo.WorkingDirectory = $ExecutionContext.SessionState.Path.CurrentFileSystemLocation.ProviderPath
			$p.StartInfo.CreateNoWindow = $true
			$p.StartInfo.RedirectStandardOutput = $true
			$p.StartInfo.RedirectStandardError = $true
			$p.StartInfo.StandardOutputEncoding = [Text.Encoding]::UTF8
			$p.StartInfo.StandardErrorEncoding = [Text.Encoding]::UTF8
			[void]$p.Start()
			$outTask = $p.StandardOutput.ReadToEndAsync()
			$errTask = $p.StandardError.ReadToEndAsync()
			$p.WaitForExit()
			[pscustomobject]@{
				ExitCode = $p.ExitCode
				StdOut   = $outTask.GetAwaiter().GetResult()
				StdErr   = $errTask.GetAwaiter().GetResult()
			}
		} finally {
			$p.Dispose()
		}
	}
	function Test-InteractiveTerminal {
		if ($env:CI -or $env:PANCODE_BACKGROUND_UPDATE -eq "1" -or $env:PANCODE_UPGRADE_PARENT -eq "1" -or -not [Environment]::UserInteractive) { return $false }
		if ([Environment]::GetCommandLineArgs() | Where-Object { $_ -ieq "-NonInteractive" -or $_ -ieq "-noni" }) { return $false }
		try { (-not [Console]::IsInputRedirected) -and (-not [Console]::IsOutputRedirected) } catch { $false }
	}
	function Test-DesktopSession { (Test-InteractiveTerminal) -and -not ($env:SSH_CONNECTION -or $env:SSH_TTY -or $env:SSH_CLIENT) }

	if ($Options.Channel -notin @("latest", "beta")) { Fail "-Channel must be latest or beta, got '$($Options.Channel)'" }
	if ($env:PANCODE_MODIFY_PATH -and $env:PANCODE_MODIFY_PATH -notin @("0", "1")) { Fail "PANCODE_MODIFY_PATH must be 1 or 0, got '$($env:PANCODE_MODIFY_PATH)'" }
	if ($env:PANCODE_INSTALL_GUI -and $env:PANCODE_INSTALL_GUI -notin @("0", "1")) { Fail "PANCODE_INSTALL_GUI must be 1 or 0, got '$($env:PANCODE_INSTALL_GUI)'" }
	$installGui = if ($Options.NoGui) { "0" } elseif ($Options.Gui) { "1" } elseif ($env:PANCODE_INSTALL_GUI) { $env:PANCODE_INSTALL_GUI } else { "ask" }
	$modifyPath = if ($Options.NoModifyPath) { $false } elseif ($Options.ModifyPath) { $true } elseif ($env:PANCODE_MODIFY_PATH -in @("0", "1")) { $env:PANCODE_MODIFY_PATH -eq "1" } else { Test-InteractiveTerminal }
	$spec = $Options.Channel
	if ($Options.Version) {
		$v = $Options.Version -replace "^v(?=\d)", ""
		if ($v -notmatch "^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$" -and $v -notin @("latest", "beta")) {
			Fail "invalid -Version '$($Options.Version)'; use an exact version such as 0.9.0, or latest or beta"
		}
		$spec = $v
	}

	if ($spec -in @("latest", "beta")) { $Options.Channel = $spec }
	if ($Options.LeavePrerelease -and $spec -ne "latest") { Fail "-LeavePrerelease only moves to the latest channel, not $spec" }
	if ($Options.Bundle -and $Options.IncludeClaudeSdk) { Fail "-IncludeClaudeSdk installs the Claude Agent SDK from npm, and a -Bundle install makes no network call; install without it, then run 'pancode programs install claude-sdk' when online" }

	$arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
	$build = switch ($arch) {
		"AMD64" { "win-x64" }
		"ARM64" { "win-arm64" }
		default { Fail "unsupported CPU '$arch'; Node.js ships win-x64 and win-arm64" }
	}
	$installRoot = if ($Options.InstallDir) { $Options.InstallDir } elseif ($env:PANCODE_HOME) { Join-Path $env:PANCODE_HOME "install" } else { Join-Path $env:LOCALAPPDATA "pancode\install" }
	$binDir = if ($Options.BinDir) { $Options.BinDir } else { Join-Path $env:USERPROFILE ".local\bin" }
	# Resolve against the PowerShell location: [IO.Path]::GetFullPath uses the
	# process directory, which `cd` in an interactive session does not move.
	function Get-AbsolutePath([string]$Path) {
		$ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Path) -replace '(?<!^[A-Za-z]:)\\+$', ''
	}
	$installRoot = Get-AbsolutePath $installRoot
	$binDir = Get-AbsolutePath $binDir
	function Get-PancodeDataDir {
		if ($env:PANCODE_DATA_DIR -and $env:PANCODE_DATA_DIR.Trim()) { return (Get-AbsolutePath $env:PANCODE_DATA_DIR.Trim()) }
		if ($env:PANCODE_HOME -and $env:PANCODE_HOME.Trim()) { return (Get-AbsolutePath (Join-Path $env:PANCODE_HOME.Trim() "data")) }
		$appData = if ($env:APPDATA -and $env:APPDATA.Trim()) { $env:APPDATA.Trim() } else { Join-Path $env:USERPROFILE "AppData\Roaming" }
		return (Get-AbsolutePath (Join-Path $appData "pancode\data"))
	}
	$pantermSupported = ($build -eq "win-x64")
	$pantermDataRoot = Get-PancodeDataDir
	function Test-PantermAlreadyInstalled([string]$Dir, [string]$BinName, [string]$ExpectedArchiveSha) {
		$receiptPath = Join-Path $Dir "pancode-install.json"
		$binPath = Join-Path $Dir $BinName
		if (-not (Test-Path -LiteralPath $receiptPath) -or -not (Test-Path -LiteralPath $binPath)) { return $false }
		try {
			$receipt = Get-Content -LiteralPath $receiptPath -Raw | ConvertFrom-Json
			if (-not $receipt -or $receipt.owner -ne "pancode") { return $false }
			if ([string]$receipt.archiveSha256 -ne $ExpectedArchiveSha) { return $false }
			if (-not $receipt.binarySha256) { return $false }
			$binSha = (Get-FileHash -Algorithm SHA256 -LiteralPath $binPath).Hash.ToLowerInvariant()
			return $binSha -eq ([string]$receipt.binarySha256).ToLowerInvariant()
		} catch {
			return $false
		}
	}
	function Get-PantermVersionFromAsset([string]$AssetName) {
		if ($AssetName -notmatch '^panterm-([0-9A-Za-z][0-9A-Za-z._-]*)-win-x64\.zip$') {
			Fail "a PanCode component failed verification; nothing was installed"
		}
		$ver = $Matches[1]
		if ($ver.Contains("..")) { Fail "a PanCode component failed verification; nothing was installed" }
		return $ver
	}
	if (($installRoot + $binDir) -match '[%\r\n"]') { Fail "Windows installer paths cannot contain percent, newline or quote characters" }
	# The helper is given the .cmd path, the launcher where no native exe is built, and installs pancode.exe beside it.
	$launcher = Join-Path $binDir "pancode.cmd"
	$exeLauncher = Join-Path $binDir "pancode.exe"
	$exeLaunchFile = Join-Path $binDir "pancode.launch"
	$bundleSource = if ($Options.Bundle) { Get-AbsolutePath $Options.Bundle } else { "PanCode $spec for $build from $ReleaseBase" }
	if ($Options.Bundle -and -not (Test-Path -LiteralPath $bundleSource)) { Fail "-Bundle $bundleSource does not exist" }

	Say "platform:     Windows $build (PowerShell $($PSVersionTable.PSVersion))"
	Say "bundle:       $bundleSource"
	Say "install root: $installRoot"
	Say "launcher:     $exeLauncher"

	if ((Test-Path -LiteralPath $launcher) -and -not ((Get-Content -LiteralPath $launcher -Raw) -match [regex]::Escape($LauncherMark)) -and -not $Options.Force) {
		Fail "refusing to overwrite $launcher, which this installer did not write; move it aside, choose another -BinDir, or pass -Force"
	}
	function Test-OwnedExeLauncher {
		(Test-Path -LiteralPath $exeLaunchFile) -and ((Get-Content -LiteralPath $exeLaunchFile -Raw) -match [regex]::Escape("launch `"$installRoot`""))
	}
	if ((Test-Path -LiteralPath $exeLauncher) -and -not (Test-OwnedExeLauncher) -and -not $Options.Force) {
		Fail "refusing to overwrite $exeLauncher, which this installer did not write for $installRoot; move it aside, choose another -BinDir, or pass -Force"
	}
	if ($Options.DryRun) {
		if ($Options.Rollback) {
			Say "would point $launcher back at the previous version recorded in $installRoot\install.json"
			Ok "dry run complete; nothing was changed"
			return
		}
		Say "would unpack the bundle into $installRoot\versions\<version>"
		Say "would run pancode upgrade --post-install (which restores any SDK components configured connections need)"
		if (-not $pantermSupported) {
			Say "PanCode will open in your terminal"
		}
		if ($modifyPath) {
			Say "would add $binDir to your user PATH if not already present (use -NoModifyPath or PANCODE_MODIFY_PATH=0 to skip)"
		}
		Ok "dry run complete; nothing was downloaded or changed"
		return
	}
	if ($Options.PantermOnly -and -not $pantermSupported) { return }

	$manifestFile = Join-Path $installRoot "install.json"
	if ($Options.Rollback -and -not (Test-Path -LiteralPath $manifestFile)) { Fail "no installer manifest at $manifestFile; nothing to roll back" }
	# The topmost directories this run creates; a run that ends with no installation removes them again.
	function Get-CreatedTop([string]$Path) {
		$top = $null
		while ($Path -and -not (Test-Path -LiteralPath $Path)) { $top = $Path; $Path = Split-Path -Parent $Path }
		$top
	}
	$createdRootTop = Get-CreatedTop $installRoot
	$createdBinTop = Get-CreatedTop $binDir
	$createdOwner = $false
	$createdVersions = $false
	New-Item -ItemType Directory -Force -Path $installRoot | Out-Null
	$lock = Join-Path $installRoot ".install-lock"
	# A killed installer skips the finally block and leaves the lock and its
	# staging prefix behind (#436). Reclaim only a lock this computer wrote
	# whose pid is gone and whose age exceeds 10 minutes; a foreign or
	# unlabelled owner is never adjudicated. Ownership moves by renaming the
	# owner's pid file, so exactly one reclaimer wins and the lock directory
	# never disappears for a concurrent run to slip in.
	$lockPid = Join-Path $lock "pid"
	$lockHost = Join-Path $lock "host"
	$thisHost = [string]$env:COMPUTERNAME
	$lockOwned = $true
	try { New-Item -ItemType Directory -Path $lock -ErrorAction Stop | Out-Null }
	catch {
		$ownerPid = ([string](Get-Content -LiteralPath $lockPid -Raw -ErrorAction SilentlyContinue)).Trim()
		$ownerHost = ([string](Get-Content -LiteralPath $lockHost -Raw -ErrorAction SilentlyContinue)).Trim()
		$parsed = 0
		$reclaimed = $false
		$inherited = $false
		if ($Options.PantermOnly -and $ownerHost -and $ownerHost -eq $thisHost -and [int]::TryParse($ownerPid, [ref]$parsed) -and $parsed -gt 0) {
			# Older installers (such as 0.9.8) hold .install-lock across `pancode upgrade --post-install`,
			# which invokes this script with -PantermOnly. Walk ParentProcessId with creation-time ordering
			# so a reused Windows PID never masquerades as a live ancestor.
			try {
				$cur = $PID
				$curProc = Get-CimInstance Win32_Process -Filter "ProcessId=$cur" -ErrorAction SilentlyContinue
				$lockTime = (Get-Item -LiteralPath $lock -ErrorAction SilentlyContinue).LastWriteTime
				for ($hop = 0; $hop -lt 32 -and $curProc -and $curProc.CreationDate; $hop++) {
					$parent = [int]$curProc.ParentProcessId
					if ($parent -le 0 -or $parent -eq $cur) { break }
					$parentProc = Get-CimInstance Win32_Process -Filter "ProcessId=$parent" -ErrorAction SilentlyContinue
					if (-not $parentProc -or -not $parentProc.CreationDate -or $parentProc.CreationDate -gt $curProc.CreationDate) { break }
					if ($parent -eq $parsed) {
						if ($lockTime -and $parentProc.CreationDate -le $lockTime.AddSeconds(5)) { $inherited = $true }
						break
					}
					$cur = $parent
					$curProc = $parentProc
				}
			} catch {
				$inherited = $false
			}
		}
		if ($inherited) {
			$lockOwned = $false
		} elseif ($ownerHost -and $ownerHost -eq $thisHost -and [int]::TryParse($ownerPid, [ref]$parsed) -and
			-not (Get-Process -Id $parsed -ErrorAction SilentlyContinue) -and
			((Get-Date) - (Get-Item -LiteralPath $lock).LastWriteTime).TotalMinutes -gt 10) {
			$claim = "$lockPid.reclaim.$PID"
			try {
				Move-Item -LiteralPath $lockPid -Destination $claim -ErrorAction Stop
				if (([string](Get-Content -LiteralPath $claim -Raw)).Trim() -eq $ownerPid) {
					Remove-Item -LiteralPath $claim -Force
					Remove-Item -LiteralPath (Join-Path $installRoot "versions\.staging-$ownerPid") -Recurse -Force -ErrorAction SilentlyContinue
					Warn "reclaimed stale installation lock $lock (pid $ownerPid on $ownerHost)"
					$reclaimed = $true
				} else {
					# A slower reclaimer took the winner's fresh pid file; hand it back.
					Move-Item -LiteralPath $claim -Destination $lockPid -ErrorAction SilentlyContinue
				}
			} catch {
				# Another reclaimer renamed the pid file first; this run stands down as locked.
			}
		}
		if ($lockOwned -and -not $reclaimed) {
			$who = if ($ownerHost) { $ownerHost } else { "an unrecorded host" }
			# Exit 75 (EX_TEMPFAIL), not 1: a held lock is another run or a recent
			# crash, so a background update retries later instead of recording a failure.
			[Console]::Error.WriteLine("[install] error: installation locked at $lock by pid $ownerPid on $who. If that process has exited, remove only that lock directory and retry.")
			exit 75
		}
	}
	if ($lockOwned) {
		[IO.File]::WriteAllText($lockHost, $thisHost)
		[IO.File]::WriteAllText($lockPid, [string]$PID)
		(Get-Item -LiteralPath $lock).LastWriteTime = Get-Date
	}
	$work = $null
	$launchMode = $null
	$preExistingChildren = @{}
	Get-CimInstance Win32_Process -Filter "ParentProcessId=$PID" -ErrorAction SilentlyContinue |
		ForEach-Object { $preExistingChildren[[int]$_.ProcessId] = $true }
	try {
	if ($Options.Rollback) {
		$old = Get-Content -LiteralPath $manifestFile -Raw | ConvertFrom-Json
		$helper = Join-Path $old.current "lib\node_modules\pancode\scripts\native-install.cjs"
		& $old.node $helper rollback $installRoot
		if ($LASTEXITCODE -ne 0) { Fail "rollback failed; active install preserved" }
		return
	}
	$owner = Join-Path $installRoot ".installer-owner"
	if (-not (Test-Path -LiteralPath (Join-Path $installRoot "install.json")) -and -not (Test-Path -LiteralPath $owner)) {
		if (Test-Path -LiteralPath (Join-Path $installRoot "versions")) { Fail "refusing to claim an existing versions directory without installer ownership" }
	}
	if ((Test-Path -LiteralPath $manifestFile) -and [int](Get-Content -LiteralPath $manifestFile -Raw | ConvertFrom-Json).schema -ne 3) {
		Fail "$installRoot holds an installation this installer cannot read. Remove that directory (your settings and sessions live elsewhere and stay), or choose another -InstallDir, then rerun."
	}
	$createdOwner = -not (Test-Path -LiteralPath $owner)
	[IO.File]::WriteAllText($owner, "pancode-installer")
	$createdVersions = -not (Test-Path -LiteralPath (Join-Path $installRoot "versions"))
	New-Item -ItemType Directory -Force -Path (Join-Path $installRoot "versions"), $binDir | Out-Null
	$work = Join-Path $installRoot (".work." + [guid]::NewGuid().ToString("N").Substring(0, 8))
	New-Item -ItemType Directory -Force -Path $work | Out-Null
		$tar = Join-Path $env:SystemRoot "System32\tar.exe"
		if (-not (Test-Path -LiteralPath $tar)) { Fail "tar.exe was not found in $env:SystemRoot\System32; PanCode's installer needs Windows 10 1803 or later" }
		# Retain every installed version while old sessions may still use it.
		$manifestPath = Join-Path $installRoot "install.json"
		$old = if (Test-Path -LiteralPath $manifestPath) { Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json } else { $null }
		if ($Options.PantermOnly) {
			if (-not $old -or -not $old.node -or -not (Test-Path -LiteralPath $old.node)) { Fail "no installer manifest at $manifestPath" }
		}
		$previous = if ($old -and $old.current -and (Test-Path -LiteralPath $old.current)) { $old.current } else { "" }
		if ($Options.Bundle) {
			$bundleFile = $bundleSource
		} else {
			$resolved = $spec
			if ($spec -in @("latest", "beta")) {
				$channelFile = Join-Path $work "channel"
				try { Get-File "$ChannelBase/$spec" $channelFile } catch { Fail "could not read $ChannelBase/$spec ($(Get-DownloadFailure $_)); check the network or proxy (HTTPS_PROXY), pass -Version <exact version>, or set PANCODE_RELEASE_MIRROR" }
				$resolved = ([string](Get-Content -LiteralPath $channelFile -TotalCount 1)).Trim()
				if ($resolved -notmatch "^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$") { Fail "$ChannelBase/$spec does not name a version" }
				if ($previous) {
					$activeVersion = $null
					try { $activeVersion = [string](Get-Content -LiteralPath (Join-Path $previous "lib\node_modules\pancode\package.json") -Raw | ConvertFrom-Json).version } catch { $activeVersion = $null }
					if ($activeVersion) {
						# The active install's own Node and npm's SemVer decide: "older", or "prerelease" when a
						# stable release is older than an active pre-release. Single-quoted JS literals avoid
						# Windows PowerShell 5.1 stripping embedded double quotes on native-command argv.
						$downgrade = & (Join-Path $previous "node.exe") -e "const s=require(process.argv[1]),r=process.argv[2],a=process.argv[3];process.stdout.write(s.valid(a)&&s.lt(r,a)?(s.prerelease(a)&&!s.prerelease(r)?'prerelease':'older'):'')" (Join-Path $previous "node_modules\npm\node_modules\semver") $resolved $activeVersion
						if ($LASTEXITCODE -ne 0) { $downgrade = "" }
						# Only an explicit request (`pancode upgrade --channel latest` passes -LeavePrerelease)
						# moves down; a recorded channel never does.
						if ($downgrade -eq "prerelease" -and $spec -eq "latest") {
							if (-not $Options.LeavePrerelease) { Fail "the $spec channel resolved to $resolved, older than the active $activeVersion; the installation was left unchanged. To leave the pre-release for stable $resolved, pass -LeavePrerelease; to return to the previous install, use -Rollback." }
							Say "leaving the pre-release $activeVersion for stable $resolved"
						} elseif ($downgrade) { Fail "the $spec channel resolved to $resolved, older than the active $activeVersion; the installation was left unchanged. To install $resolved, pass -Version $resolved; to return to the previous install, use -Rollback." }
					}
				}
				Say "resolved $spec to $resolved"
			}
			$asset = "pancode-$resolved-$build.tar.gz"
			$sums = Join-Path $work "SHA256SUMS"
			try { Get-File "$ReleaseBase/v$resolved/SHA256SUMS" $sums } catch {
				$why = Get-DownloadFailure $_
				# A missing release is an answer, not a network fault.
				if ($why -eq "not found") {
					$hint = if ($spec -eq $resolved) { "; check the version, or leave out -Version to install the latest release" } else { "" }
					Fail "PanCode $resolved is not published at $ReleaseBase (it has no v$resolved/SHA256SUMS)$hint"
				}
				Fail "could not read $ReleaseBase/v$resolved/SHA256SUMS ($why); check the network or proxy (HTTPS_PROXY)"
			}
			if (-not $Options.PantermOnly) {
				$expected = (Get-Content -LiteralPath $sums | Where-Object { $_ -match "^([0-9a-f]{64})\s+\*?$([regex]::Escape($asset))$" } | Select-Object -First 1) -replace "\s.*$", ""
				if (-not $expected) { Fail "PanCode $resolved ships no $build bundle" }
				$bundleFile = Join-Path $work $asset
				Say "downloading $asset"
				try { Get-File "$ReleaseBase/v$resolved/$asset" $bundleFile } catch { Fail "could not download $ReleaseBase/v$resolved/$asset ($(Get-DownloadFailure $_))" }
				$actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $bundleFile).Hash.ToLowerInvariant()
				if ($actual -ne $expected) { Fail "$asset has SHA-256 $actual, but the release lists $expected; nothing was installed" }
				Ok "verified $asset (sha256 $expected)"
			}
		}

		# Fetch (or locate beside -Bundle) and verify PanTerm before activating PanCode,
		# so a missing or corrupted release asset fails before the active PanCode install moves.
		$pantermArchive = $null
		$pantermAsset = $null
		$pantermVersion = $null
		$pantermExpectedSha = $null
		$pantermInstallDir = $null
		$pantermReused = $false
		$pantermChanged = $false
		if (-not $pantermSupported) {
			Say "PanCode will open in your terminal"
		} elseif (-not $Options.Bundle) {
			$ptMatches = @()
			foreach ($line in Get-Content -LiteralPath $sums) {
				$cleanLine = $line.TrimEnd("`r")
				if ($cleanLine -match '^(\S+)\s+\*?(panterm-[0-9A-Za-z][0-9A-Za-z._-]*-win-x64\.zip)$') {
					$rawSha = $Matches[1].ToLowerInvariant()
					$rawAsset = $Matches[2]
					if ($rawSha -notmatch '^[0-9a-f]{64}$') { Fail "a PanCode component failed verification; nothing was installed" }
					$ptMatches += [pscustomobject]@{ Sha = $rawSha; Asset = $rawAsset }
				}
			}
			if ($ptMatches.Count -eq 0) {
				$resolvedBase = ($resolved -split '-')[0]
				if ([version]$resolvedBase -ge [version]"0.9.9") {
					Fail "a PanCode component is missing from the release for $resolved; nothing was installed"
				}
			} elseif ($ptMatches.Count -gt 1) {
				Fail "a PanCode component failed verification; nothing was installed"
			} else {
				$pantermExpectedSha = $ptMatches[0].Sha
				$pantermAsset = $ptMatches[0].Asset
				$pantermVersion = Get-PantermVersionFromAsset $pantermAsset
				$pantermInstallDir = Join-Path $pantermDataRoot "tools\panterm\$pantermVersion"
				if (Test-PantermAlreadyInstalled $pantermInstallDir "panterm.exe" $pantermExpectedSha) {
					$pantermReused = $true
				} else {
					$pantermArchive = Join-Path $work $pantermAsset
					try { Get-File "$ReleaseBase/v$resolved/$pantermAsset" $pantermArchive } catch { Fail "could not download a PanCode component ($(Get-DownloadFailure $_)); nothing was installed" }
					$ptActual = (Get-FileHash -Algorithm SHA256 -LiteralPath $pantermArchive).Hash.ToLowerInvariant()
					if ($ptActual -ne $pantermExpectedSha) { Fail "a PanCode component failed verification; nothing was installed" }
				}
			}
		} else {
			$bundleDir = Split-Path -Parent $bundleSource
			$ptCandidates = @(Get-ChildItem -LiteralPath $bundleDir -File -Filter "panterm-*-win-x64.zip" -ErrorAction SilentlyContinue)
			if ($ptCandidates.Count -gt 1) {
				Fail "multiple copies of an optional PanCode component were found beside $bundleSource; keep only one and rerun"
			} elseif ($ptCandidates.Count -eq 0) {
				Say "PanCode will open in your terminal"
			} else {
				$pantermArchive = $ptCandidates[0].FullName
				$pantermAsset = $ptCandidates[0].Name
				$pantermVersion = Get-PantermVersionFromAsset $pantermAsset
				$ptActual = (Get-FileHash -Algorithm SHA256 -LiteralPath $pantermArchive).Hash.ToLowerInvariant()
				$bundleSums = Join-Path $bundleDir "SHA256SUMS"
				$ptSidecar = "$pantermArchive.sha256"
				$ptSumsSha = $null
				$ptSidecarSha = $null
				if (Test-Path -LiteralPath $bundleSums) {
					foreach ($line in Get-Content -LiteralPath $bundleSums) {
						$cleanLine = $line.TrimEnd("`r")
						if ($cleanLine -match "^(\S+)\s+\*?$([regex]::Escape($pantermAsset))$") {
							$rawSha = $Matches[1].ToLowerInvariant()
							if ($rawSha -notmatch '^[0-9a-f]{64}$') { Fail "a PanCode component failed verification; nothing was installed" }
							$ptSumsSha = $rawSha
							break
						}
					}
				}
				if (Test-Path -LiteralPath $ptSidecar) {
					$sidecarLine = (Get-Content -LiteralPath $ptSidecar | Where-Object { $_.Trim() } | Select-Object -First 1)
					if (-not $sidecarLine -or $sidecarLine.TrimEnd("`r") -notmatch '^([0-9A-Fa-f]{64})(?:\s+\*?(.+))?$') {
						Fail "a PanCode component failed verification; nothing was installed"
					}
					$ptSidecarSha = $Matches[1].ToLowerInvariant()
					$sidecarName = if ($Matches[2]) { $Matches[2].Trim() } else { "" }
					if ($sidecarName -and $sidecarName -ne $pantermAsset) {
						Fail "a PanCode component failed verification; nothing was installed"
					}
				}
				if ($ptSumsSha -and $ptSidecarSha -and $ptSumsSha -ne $ptSidecarSha) {
					Fail "a PanCode component failed verification; nothing was installed"
				}
				$ptExpected = $null
				if ($ptSumsSha) {
					$ptExpected = $ptSumsSha
				} elseif ($ptSidecarSha) {
					$ptExpected = $ptSidecarSha
				} else {
					Warn "skipped an unverified optional PanCode component beside $bundleSource; PanCode will open in your terminal"
					$pantermArchive = $null
				}
				if ($pantermArchive) {
					if ($ptActual -ne $ptExpected) { Fail "a PanCode component failed verification; nothing was installed" }
					$pantermExpectedSha = $ptActual
					$pantermInstallDir = Join-Path $pantermDataRoot "tools\panterm\$pantermVersion"
					if (Test-PantermAlreadyInstalled $pantermInstallDir "panterm.exe" $pantermExpectedSha) {
						$pantermReused = $true
					}
				}
			}
		}
		if ($Options.PantermOnly) {
			$node = [string]$old.node
		} else {
		# Each version prefix records the digest of the bundle it came from, so reinstalling that bundle
		# activates the prefix again instead of unpacking a second copy beside it.
		$bundleDigest = (Get-FileHash -Algorithm SHA256 -LiteralPath $bundleFile).Hash.ToLowerInvariant()
		$final = $null
		$bundlePackage = $null
		foreach ($kept in Get-ChildItem -LiteralPath (Join-Path $installRoot "versions") -Directory) {
			$dir = $kept.FullName
			# A copy that cannot be read, run or matched to this archive is a miss, and the bundle unpacks beside it.
			try {
				$receipt = Join-Path $dir ".pancode-bundle-sha256"
				if ($kept.Name.StartsWith(".") -or -not (Test-Path -LiteralPath $receipt) -or ([string](Get-Content -LiteralPath $receipt -TotalCount 1)).Trim() -ne $bundleDigest) { continue }
				if ((Test-Path -LiteralPath (Join-Path $dir ".pancode-refused-candidate")) -or
					-not (Test-Path -LiteralPath (Join-Path $dir "node.exe")) -or
					-not (Test-Path -LiteralPath (Join-Path $dir "lib\node_modules\pancode\dist\cli\index.js")) -or
					-not (Test-Path -LiteralPath (Join-Path $dir "lib\node_modules\pancode\scripts\native-install.cjs"))) { continue }
				if (-not $bundlePackage) { $bundlePackage = ((& $tar -xzOf $bundleFile "./lib/node_modules/pancode/package.json") -join "`n") | ConvertFrom-Json }
				$keptVersion = & (Join-Path $dir "node.exe") -e 'try{const p=require(process.argv[1]);if(p.name!==process.argv[2])process.exit(1);process.stdout.write(p.version)}catch{process.exit(1)}' (Join-Path $dir "lib\node_modules\pancode\package.json") $PackageName
				if ($LASTEXITCODE -ne 0 -or $bundlePackage.name -ne $PackageName -or [string]$keptVersion -ne [string]$bundlePackage.version) { continue }
				# The bundle's helper runs the check activation runs; a copy that fails it is left as it is.
				$null = & (Join-Path $dir "node.exe") (Join-Path $dir "lib\node_modules\pancode\scripts\native-install.cjs") probe $dir
				if ($LASTEXITCODE -ne 0) { continue }
			} catch { continue }
			$final = $dir
			$pkg = [pscustomobject]@{ version = [string]$keptVersion }
			break
		}
		$reused = [bool]$final
		if ($reused) {
			Say "this bundle is already unpacked at versions\$(Split-Path -Leaf $final); using it"
		} else {
			$staging = Join-Path $installRoot "versions\.staging-$PID"
			New-Item -ItemType Directory -Force -Path $staging | Out-Null
			& $tar -xzf $bundleFile -C $staging
			if ($LASTEXITCODE -ne 0) { Fail "could not unpack $bundleFile under $installRoot (a full disk, or not a PanCode bundle)" }
			$pkgJson = Join-Path $staging "lib\node_modules\pancode\package.json"
			if (-not (Test-Path -LiteralPath (Join-Path $staging "node.exe")) -or -not (Test-Path -LiteralPath $pkgJson)) { Fail "$bundleFile is not a PanCode bundle for Windows" }
			$ran = & (Join-Path $staging "node.exe") -e "process.stdout.write(process.versions.node)"
			if ($LASTEXITCODE -ne 0 -or -not $ran) { Fail "the bundled Node in $bundleFile does not run" }
			Ok "Node v$ran runs ($build)"
			$pkg = Get-Content -LiteralPath $pkgJson -Raw | ConvertFrom-Json
			if ($pkg.name -ne $PackageName) { Fail "$bundleFile does not hold the $PackageName package" }
			$final = Join-Path $installRoot "versions\$($pkg.version)"
			if (Test-Path -LiteralPath $final) { $final = "$final-$(Get-Date -Format yyyyMMddHHmmss)-$PID" }
			Move-DirectoryWithRetry $staging $final
			Set-Content -LiteralPath (Join-Path $final ".pancode-bundle-sha256") -Value $bundleDigest
		}
		$node = Join-Path $final "node.exe"
		$entry = Join-Path $final "lib\node_modules\pancode\dist\cli\index.js"
		if ($Options.IncludeClaudeSdk) {
			& $node $entry programs install claude-sdk
			if ($LASTEXITCODE -ne 0) { Fail "Claude SDK provisioning failed; previous launcher remains active." }
		}
		Ok "installed PanCode $($pkg.version)"

		$helper = Join-Path $final "lib\node_modules\pancode\scripts\native-install.cjs"
		if (-not (Test-Path -LiteralPath $helper)) { Fail "candidate lacks lifecycle helper; previous install remains active. Run: pancode doctor --fix" }
		$pin = if ($Options.Bundle -or $Options.Version -match "^v?\d+\.\d+\.\d+") { [string]$pkg.version } else { "-" }
		$auto = if ($Options.NoAutoUpdate -or $env:PANCODE_AUTO_UPDATE -eq "0") { "0" } elseif ($env:PANCODE_AUTO_UPDATE -eq "1") { "1" } else { "preserve" }
		if ($Options.AutoUpdate) { $auto = "1" }
		$post = if ($Options.NoPostInstall) { "0" } else { "1" }
		$pinSource = if ($Options.Bundle) { "bundle-file" } else { "version-flag" }
		& $node $helper activate $installRoot $final $launcher $Options.Channel $pin $auto $post $pinSource
		# The pancode on PATH is still the previous version, and a version that predates a repair reports nothing to fix.
		# A reused prefix may be the active or previous version, which this run did not bring.
		if ($LASTEXITCODE -ne 0 -and -not $reused) { New-Item -ItemType File -Force -Path (Join-Path $final ".pancode-refused-candidate") | Out-Null }
		if ($LASTEXITCODE -ne 0) {
			$activeVersion = $null
			if ($previous) {
				try { $activeVersion = (Get-Content -LiteralPath (Join-Path $previous "lib\node_modules\pancode\package.json") -Raw | ConvertFrom-Json).version } catch { $activeVersion = $null }
			}
			# An older version rejects keys a newer one wrote, and its own doctor --fix exits 1 and changes nothing.
			if ($activeVersion -and [version](($pkg.version -split '-')[0]) -lt [version](($activeVersion -split '-')[0])) {
				Fail "candidate checks failed; previous install remains active. PanCode $($pkg.version) is older than the active $activeVersion, and doctor --fix cannot make it read settings a newer version wrote, whatever the lines above advise. To use $($pkg.version), remove the keys named above from settings.yaml, then rerun this installer."
			}
			$repair = "& '" + $node.Replace("'", "''") + "' '" + $entry.Replace("'", "''") + "' doctor --fix --yes"
			Fail "candidate checks failed; previous install remains active. Repair with the new version itself, then rerun this installer: $repair"
		}
		# When the candidate's helper installed pancode.cmd as the launcher, an exe left beside it would run first.
		$activeLauncher = ""
		try { $activeLauncher = [string](Get-Content -LiteralPath $manifestFile -Raw | ConvertFrom-Json).launcher } catch { $activeLauncher = "" }
		if ($activeLauncher -ne $exeLauncher -and (Test-Path -LiteralPath $exeLauncher) -and (Test-OwnedExeLauncher)) {
			$aside = "$exeLauncher.$([guid]::NewGuid()).old"
			Move-Item -LiteralPath $exeLauncher -Destination $aside
			Remove-Item -LiteralPath $aside, $exeLaunchFile -Force -ErrorAction SilentlyContinue
		}
		if ($activeLauncher) { $launcher = $activeLauncher }
		$reported = & $node $entry --version
		if ($LASTEXITCODE -ne 0) { Fail "active CLI failed version check" }
		Ok "$reported"
		}

		# Unpack verified PanTerm into <data>\tools\panterm\<version>\panterm.exe before post-install and GUI
		# background/Start Menu setup so both find and target PanTerm (I-6 d/e).
		if ($pantermSupported -and ($pantermReused -or $pantermArchive)) {
			$ptScript = Join-Path $work "install-panterm.cjs"
			$ptCode = @'
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");

const [archivePath, destDir, version, asset, archiveSha256, dataRoot, installRoot, reusedFlag] = process.argv.slice(2);
const binName = "panterm.exe";

function recordAndPrunePantermVersions(parent) {
	const keep = new Set([version]);
	if (installRoot) {
		const versionsDir = path.join(installRoot, "versions");
		const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
		try {
			const rec = JSON.parse(fs.readFileSync(path.join(installRoot, "install.json"), "utf8"));
			const cur = typeof rec?.current === "string" && rec.current ? real(rec.current) : "";
			if (cur && cur.toLowerCase().startsWith((real(versionsDir) + path.sep).toLowerCase()) && fs.lstatSync(cur).isDirectory()) {
				fs.writeFileSync(path.join(cur, ".pancode-panterm-version"), version + "\n");
			}
		} catch {}
		try {
			for (const name of fs.readdirSync(versionsDir)) {
				if (name.startsWith(".")) continue;
				const prefix = path.join(versionsDir, name);
				try {
					if (fs.existsSync(path.join(prefix, ".pancode-refused-candidate"))) continue;
					const v = fs.readFileSync(path.join(prefix, ".pancode-panterm-version"), "utf8").trim();
					if (v) keep.add(v);
				} catch {}
			}
		} catch {}
	}
	const now = Date.now();
	let entries;
	try { entries = fs.readdirSync(parent); } catch { return; }
	for (const entry of entries) {
		if (keep.has(entry)) continue;
		const full = path.join(parent, entry);
		let st;
		try { st = fs.lstatSync(full); } catch { continue; }
		if (!st.isDirectory()) continue;
		if (/^\..+\.(?:replaced|incomplete)-/.test(entry)) {
			if (now - st.mtimeMs >= 3600000) {
				try { fs.rmSync(full, { recursive: true, force: true }); } catch {}
			}
			continue;
		}
		if (entry.startsWith(".")) continue;
		try {
			const siblingReceipt = JSON.parse(fs.readFileSync(path.join(full, "pancode-install.json"), "utf8"));
			if (siblingReceipt && siblingReceipt.owner === "pancode") {
				fs.rmSync(full, { recursive: true, force: true });
			}
		} catch {}
	}
}

if (reusedFlag === "1") {
	recordAndPrunePantermVersions(path.dirname(destDir));
	process.exit(0);
}

function sha256(buf) {
	return crypto.createHash("sha256").update(buf).digest("hex");
}

function cleanArchiveRel(raw) {
	if (!raw || raw.includes("\0") || raw.includes("\\")) throw new Error("unsafe archive member: " + raw);
	const norm = raw.replace(/^\.\//, "");
	if (norm.startsWith("/") || /^[A-Za-z]:/.test(norm)) throw new Error("absolute archive member: " + raw);
	const parts = norm.split("/");
	if (parts.some((p) => p === ".." || p === ".")) throw new Error("traversal archive member: " + raw);
	if (parts[0] !== "panterm") throw new Error("unexpected archive root: " + raw);
	const rel = parts.slice(1).join("/");
	if (!rel) return null;
	if (parts.slice(1).some((p) => !p)) throw new Error("malformed archive member: " + raw);
	return rel;
}

function readZip(file) {
	const buf = fs.readFileSync(file);
	const minEnd = Math.max(0, buf.length - 22 - 65535);
	let eocd = -1;
	for (let i = buf.length - 22; i >= minEnd; i--) {
		if (buf.readUInt32LE(i) === 0x06054b50) {
			const commentLen = buf.readUInt16LE(i + 20);
			if (i + 22 + commentLen === buf.length) { eocd = i; break; }
		}
	}
	if (eocd < 0) throw new Error("invalid zip archive (missing EOCD): " + file);
	const entryCount = buf.readUInt16LE(eocd + 10);
	const cdSize = buf.readUInt32LE(eocd + 12);
	const cdOffset = buf.readUInt32LE(eocd + 16);
	if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
		throw new Error("ZIP64 archives are not supported");
	}
	const files = new Map();
	let pos = cdOffset;
	for (let i = 0; i < entryCount; i++) {
		if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
			throw new Error("corrupt zip central directory: " + file);
		}
		const flags = buf.readUInt16LE(pos + 8);
		const method = buf.readUInt16LE(pos + 10);
		const crc = buf.readUInt32LE(pos + 16);
		const compSize = buf.readUInt32LE(pos + 20);
		const uncompSize = buf.readUInt32LE(pos + 24);
		const nameLen = buf.readUInt16LE(pos + 28);
		const extraLen = buf.readUInt16LE(pos + 30);
		const commentLen = buf.readUInt16LE(pos + 32);
		const extAttr = buf.readUInt32LE(pos + 38);
		const localOffset = buf.readUInt32LE(pos + 42);
		const rawName = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
		pos += 46 + nameLen + extraLen + commentLen;
		if ((flags & 1) !== 0) throw new Error("encrypted zip entry unsupported: " + rawName);
		const unixType = (extAttr >>> 16) & 0o170000;
		if (unixType === 0o120000) throw new Error("symlink entry refused in zip: " + rawName);
		if (rawName.endsWith("/")) {
			const trimmed = rawName.replace(/^\.\//, "").replace(/\/+$/, "");
			if (trimmed && trimmed !== ".") cleanArchiveRel(trimmed);
			continue;
		}
		const rel = cleanArchiveRel(rawName);
		if (!rel) continue;
		if (files.has(rel)) throw new Error("duplicate archive entry: " + rel);
		if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
			throw new Error("corrupt zip local header for: " + rawName);
		}
		const lNameLen = buf.readUInt16LE(localOffset + 26);
		const lExtraLen = buf.readUInt16LE(localOffset + 28);
		const dataStart = localOffset + 30 + lNameLen + lExtraLen;
		if (dataStart + compSize > buf.length) throw new Error("truncated zip entry: " + rawName);
		const comp = buf.subarray(dataStart, dataStart + compSize);
		let data;
		if (method === 0) data = Buffer.from(comp);
		else if (method === 8) data = zlib.inflateRawSync(comp);
		else throw new Error("unsupported zip compression method " + method + " for " + rawName);
		if (data.length !== uncompSize) throw new Error("size mismatch in zip entry: " + rawName);
		if ((zlib.crc32(data) >>> 0) !== crc) throw new Error("CRC32 mismatch in zip entry: " + rawName);
		files.set(rel, data);
	}
	return files;
}

const files = readZip(archivePath);
const binBytes = files.get(binName);
if (!binBytes || binBytes.length === 0) {
	throw new Error("archive is missing required executable");
}
const binarySha256 = sha256(binBytes);
const sortedRel = [...files.keys()].sort();
const fileSha256 = Object.fromEntries(sortedRel.map((rel) => [rel, sha256(files.get(rel))]));
const receipt = {
	schema: 1,
	owner: "pancode",
	id: "panterm",
	version,
	target: "win-x64",
	archive: asset,
	archiveSha256,
	binary: binName,
	binarySha256,
	files: sortedRel,
	fileSha256,
	installedAt: new Date().toISOString(),
};
const receiptJson = JSON.stringify(receipt, null, 2) + "\n";

if (!fs.existsSync(dataRoot)) {
	fs.mkdirSync(dataRoot, { recursive: true });
	try { fs.writeFileSync(path.join(dataRoot, ".pancode-root"), "data\n", { flag: "wx" }); } catch {}
}
const parent = path.dirname(destDir);
fs.mkdirSync(parent, { recursive: true });

const sweepOld = (dir) => {
	for (const entry of fs.readdirSync(dir)) {
		const full = path.join(dir, entry);
		let st;
		try { st = fs.lstatSync(full); } catch { continue; }
		if (st.isDirectory()) sweepOld(full);
		else if (/\.old$/i.test(entry)) {
			try { fs.rmSync(full, { force: true }); } catch {}
		}
	}
};

const writeAtomicWin = (targetFile, data) => {
	fs.mkdirSync(path.dirname(targetFile), { recursive: true });
	const tmp = targetFile + "." + process.pid + ".tmp";
	try {
		fs.writeFileSync(tmp, data);
		try {
			fs.renameSync(tmp, targetFile);
		} catch (err) {
			if (!["EBUSY", "EPERM", "EACCES"].includes(err && err.code) || !fs.existsSync(targetFile)) throw err;
			const aside = targetFile + "." + process.pid + ".old";
			fs.renameSync(targetFile, aside);
			try {
				fs.renameSync(tmp, targetFile);
			} catch (err2) {
				try { fs.renameSync(aside, targetFile); } catch {}
				throw err2;
			}
		}
	} finally {
		fs.rmSync(tmp, { force: true });
	}
};

const installInPlace = () => {
	const existingReceiptPath = path.join(destDir, "pancode-install.json");
	let existingReceipt = null;
	if (fs.existsSync(existingReceiptPath)) {
		try {
			const parsed = JSON.parse(fs.readFileSync(existingReceiptPath, "utf8"));
			if (parsed && parsed.owner === "pancode") existingReceipt = parsed;
		} catch {}
	}
	fs.mkdirSync(destDir, { recursive: true });
	sweepOld(destDir);
	for (const rel of sortedRel) {
		writeAtomicWin(path.join(destDir, ...rel.split("/")), files.get(rel));
	}
	if (existingReceipt && Array.isArray(existingReceipt.files)) {
		const nextSet = new Set(sortedRel);
		for (const prev of existingReceipt.files) {
			const prevPath = typeof prev === "string" ? prev : (prev && typeof prev.path === "string" ? prev.path : "");
			if (!prevPath || nextSet.has(prevPath) || prevPath.includes("..") || prevPath.startsWith("/")) continue;
			try { fs.rmSync(path.join(destDir, ...prevPath.split("/")), { force: true }); } catch {}
		}
	}
	writeAtomicWin(existingReceiptPath, Buffer.from(receiptJson, "utf8"));
};

const stamp = process.pid + "-" + Date.now().toString(36);
const staging = path.join(parent, "." + version + ".incomplete-" + stamp);
const retired = path.join(parent, "." + version + ".replaced-" + stamp);
let retiredOld = false;
let fallbackInPlace = false;
try {
	fs.mkdirSync(staging, { recursive: true });
	for (const rel of sortedRel) {
		const out = path.join(staging, ...rel.split("/"));
		fs.mkdirSync(path.dirname(out), { recursive: true });
		fs.writeFileSync(out, files.get(rel));
	}
	fs.writeFileSync(path.join(staging, "pancode-install.json"), receiptJson);
	if (fs.existsSync(destDir)) {
		try {
			fs.renameSync(destDir, retired);
			retiredOld = true;
		} catch (err) {
			if (["EBUSY", "EPERM", "EACCES"].includes(err && err.code)) {
				fallbackInPlace = true;
			} else {
				throw err;
			}
		}
	}
	if (!fallbackInPlace) {
		fs.renameSync(staging, destDir);
		if (retiredOld) {
			try { fs.rmSync(retired, { recursive: true, force: true }); } catch {}
			retiredOld = false;
		}
	}
} catch (err) {
	fs.rmSync(staging, { recursive: true, force: true });
	if (retiredOld && !fs.existsSync(destDir)) {
		try { fs.renameSync(retired, destDir); } catch {}
	}
	throw err;
}
if (fallbackInPlace) {
	fs.rmSync(staging, { recursive: true, force: true });
	installInPlace();
}
recordAndPrunePantermVersions(parent);
'@
			$ptOk = try {
				[IO.File]::WriteAllText($ptScript, $ptCode, [Text.UTF8Encoding]::new($false))
				$ptResult = Invoke-NativeCapture $node @($ptScript, $(if ($pantermArchive) { $pantermArchive } else { "" }), $pantermInstallDir, $pantermVersion, $pantermAsset, $pantermExpectedSha, $pantermDataRoot, $installRoot, $(if ($pantermReused) { "1" } else { "0" }))
				(-not $pantermReused) -and ($ptResult.ExitCode -eq 0) -and (Test-Path -LiteralPath (Join-Path $pantermInstallDir "panterm.exe"))
			} catch { $false }
			if (-not $pantermReused) {
				if ($ptOk) {
					$pantermChanged = $true
				} else {
					$ptRerun = if ($Options.Bundle) { "powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 -Bundle '$bundleSource'" } else { "irm https://pancode.dev/install.ps1 | iex" }
					Warn "PanCode is installed, but an optional desktop component could not be set up; PanCode will open in your terminal. Rerun the installer to retry: $ptRerun"
				}
			}
		}
		if ($Options.PantermOnly) { return }
		if (-not $Options.NoPostInstall) {
			$savedInstallGui = $env:PANCODE_INSTALL_GUI
			$savedBundle = $env:PANCODE_BUNDLE
			$env:PANCODE_INSTALL_GUI = $installGui
			# A bundle install makes no network call, so the post-install restores no SDK component from npm.
			if ($Options.Bundle) { $env:PANCODE_BUNDLE = $bundleSource } else { Remove-Item Env:PANCODE_BUNDLE -ErrorAction SilentlyContinue }
			try {
				& $node $entry upgrade --post-install
			} finally {
				if ($null -eq $savedInstallGui) { Remove-Item Env:PANCODE_INSTALL_GUI -ErrorAction SilentlyContinue } else { $env:PANCODE_INSTALL_GUI = $savedInstallGui }
				if ($null -eq $savedBundle) { Remove-Item Env:PANCODE_BUNDLE -ErrorAction SilentlyContinue } else { $env:PANCODE_BUNDLE = $savedBundle }
			}
			if ($LASTEXITCODE -ne 0) { Fail "PanCode is installed, but local initialization needs attention. Run pancode upgrade --post-install; the previous version remains available with: pancode upgrade --rollback" }
		}

		# Read and write the raw registry value: [Environment]::SetEnvironmentVariable
		# would store it as REG_SZ and stop %USERPROFILE%-style entries expanding.
		function Path-Contains([string]$Path, [string]$Directory) {
			$entries = @([Environment]::ExpandEnvironmentVariables($Path) -split ";" | ForEach-Object { $_.Trim().Trim('"').TrimEnd("\") })
			return $entries -contains $Directory.TrimEnd("\")
		}
		$envKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", [bool]$modifyPath)
		try {
			$rawPath = if ($envKey) { [string]$envKey.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames) } else { "" }
			$onPath = Path-Contains $rawPath $binDir
			if (-not $onPath -and $modifyPath) {
				if (-not $envKey) { $envKey = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey("Environment") }
				$kind = if ($envKey.GetValueNames() -contains "Path") { $envKey.GetValueKind("Path") } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }
				$envKey.SetValue("Path", ((@($rawPath.TrimEnd(";"), $binDir) | Where-Object { $_ }) -join ";"), $kind)
				& $node $helper path-added $installRoot $binDir
				if ($LASTEXITCODE -ne 0) { Fail "PATH was added but ownership receipt could not be written; review $manifestPath" }
				# Setting any user variable broadcasts WM_SETTINGCHANGE so new terminals see the change.
				[Environment]::SetEnvironmentVariable("PANCODE_PATH_REFRESH", $null, "User")
				Ok "added $binDir to your user PATH"
			}
			# A terminal opened before an earlier install still has a stale process PATH.
			if ($modifyPath -and -not (Path-Contains $env:Path $binDir)) { $env:Path = "$binDir;$env:Path" }
		} finally {
			if ($envKey) { $envKey.Dispose() }
		}
		$onCurrentPath = Path-Contains $env:Path $binDir
		$run = if (-not $InvokedAsFile -and $onCurrentPath) { "pancode" } else { "& '" + $launcher.Replace("'", "''") + "'" }
		if (-not $modifyPath -and -not $onCurrentPath) { Say "PATH changes disabled; use the launcher commands below." }

		$guiReady = $false
		if ($installGui -ne "0" -and ($installGui -eq "1" -or (Test-DesktopSession))) {
			$guiReady = $installGui -eq "ask" -and (-not $pantermChanged) -and (& {
				try {
					$statusResult = Invoke-NativeCapture $node @($entry, "gui", "background", "status")
					if ($statusResult.ExitCode -ne 0) { return $false }
					$status = $statusResult.StdOut | ConvertFrom-Json
					if (-not $status -or $status.status -ne "installed") { return $false }
					if ($status.desktop -and $status.desktop -ne "installed") { return $false }
					if ($status.windows -eq "absent") { return $false }
					if ($status.directory -and (Test-Path -LiteralPath (Join-Path $status.directory "server.json"))) {
						$pkg = [string](Get-Content -LiteralPath (Join-Path $status.directory "server.json") -Raw | ConvertFrom-Json).packageRoot
						return [bool]$pkg -and ([IO.Path]::GetFullPath($pkg)).StartsWith((Join-Path $installRoot "versions").TrimEnd("\") + "\", [StringComparison]::OrdinalIgnoreCase)
					}
					$true
				} catch { $false }
			})
			if (-not $guiReady) {
				$guiResult = Invoke-NativeCapture $node @($entry, "gui", "background", "install", "--json")
				$guiExit = $guiResult.ExitCode
				$guiErrText = [string]$guiResult.StdErr
				if ($guiExit -eq 0) {
					$guiReady = $true
					$guiWarnings = @()
					try {
						$guiReport = $guiResult.StdOut | ConvertFrom-Json
						if ($guiReport -and $guiReport.warning) { $guiWarnings += [string]$guiReport.warning }
						if ($guiReport -and $guiReport.windows -and $guiReport.windows.warning) { $guiWarnings += [string]$guiReport.windows.warning }
					} catch {
						# Non-JSON desktop report still leaves the service ready; warning parsing is best-effort.
					}
					Ok "background service ready; PanCode is in the Start Menu (PanCode); web view: pancode gui (or /web inside a session)"
					foreach ($w in ($guiWarnings | Where-Object { $_ -and $_.Trim() } | Select-Object -Unique)) { Warn $w }
					Say "the web view uses PanCode's saved credentials; save a key that lives only in your shell with: pancode auth login <connection>"
				} elseif ($guiErrText -match "belongs to another installation") {
					Warn "the background service runs from another installation and was left as it is; move it to this one with: $run gui background install --handover"
				} elseif ($guiErrText -match "A shortcut at .* already exists and cannot be verified as PanCode's") {
					if ($guiErrText) {
						[Console]::Error.Write($guiErrText)
						if (-not $guiErrText.EndsWith("`n")) { [Console]::Error.WriteLine() }
					}
					Warn "the background service was not set up because that shortcut could not be verified as PanCode's; move it aside, then run in PowerShell: $run gui background install"
				} else {
					if ($guiErrText) {
						[Console]::Error.Write($guiErrText)
						if (-not $guiErrText.EndsWith("`n")) { [Console]::Error.WriteLine() }
					}
					Warn "the background service was not set up. Retry with: pancode doctor --fix (verified service handover waits until active work finishes)"
				}
			}
		}

		$launchMode = if ((Test-DesktopSession) -and -not $Options.Yes -and $installGui -ne "0" -and $guiReady) { "prompt" } else { "next" }
	} finally {
		# Stopping this script (Ctrl+C, a quitting session) leaves tar or a
		# candidate check running and writing into staging; end only children
		# this run started before the lock and staging go (#436), never the
		# caller shell's own console host (conhost.exe / OpenConsole.exe).
		Get-CimInstance Win32_Process -Filter "ParentProcessId=$PID" -ErrorAction SilentlyContinue |
			Where-Object {
				-not $preExistingChildren.ContainsKey([int]$_.ProcessId) -and
				$_.Name -notin @("conhost.exe", "OpenConsole.exe")
			} |
			ForEach-Object { & taskkill.exe /T /F /PID $_.ProcessId 2>$null | Out-Null }
		if ($work) { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue }
		Remove-Item -LiteralPath (Join-Path $installRoot "versions\.staging-$PID") -Recurse -Force -ErrorAction SilentlyContinue
		# A run that ends with no installation takes back only what it created, while it still holds the lock; a
		# directory that holds anything stays, so an existing root or a kept version is left as it was.
		function Remove-IfEmpty([string]$Path) {
			if ((Test-Path -LiteralPath $Path) -and -not (Get-ChildItem -LiteralPath $Path -Force -ErrorAction SilentlyContinue)) {
				Remove-Item -LiteralPath $Path -Force -ErrorAction SilentlyContinue
				return -not (Test-Path -LiteralPath $Path)
			}
			$false
		}
		function Remove-CreatedChain([string]$Path, [string]$Top) {
			while ($Top -and (Remove-IfEmpty $Path) -and $Path -ne $Top) { $Path = Split-Path -Parent $Path }
		}
		$unclaimed = -not (Test-Path -LiteralPath (Join-Path $installRoot "install.json"))
		if ($lockOwned) {
			if ($unclaimed) {
				if ($createdVersions) { Remove-IfEmpty (Join-Path $installRoot "versions") | Out-Null }
				if ($createdOwner) { Remove-Item -LiteralPath (Join-Path $installRoot ".installer-owner") -Force -ErrorAction SilentlyContinue }
			}
			Remove-Item -LiteralPath $lock -Recurse -Force -ErrorAction SilentlyContinue
			if ($unclaimed) {
				Remove-CreatedChain $installRoot $createdRootTop
				Remove-CreatedChain $binDir $createdBinTop
			}
		}
	}
	if ($launchMode -eq "prompt") {
		Write-Host "`nStart PanCode now?`n  1) PanCode (default)`n  2) Later"
		$choice = Read-Host "Choice [1]"
		$choice = if ($null -eq $choice) { "2" } else { $choice.Trim() }
		if ($choice -eq "" -or $choice -eq "1" -or $choice -match "^[PpYy]") {
			Say "next time, open PanCode from the Start Menu (PanCode)."
			$windowOpened = $false
			$ptStateDir = if ($env:PANCODE_STATE_DIR -and $env:PANCODE_STATE_DIR.Trim()) {
				Get-AbsolutePath $env:PANCODE_STATE_DIR.Trim()
			} elseif ($env:PANCODE_HOME -and $env:PANCODE_HOME.Trim()) {
				Get-AbsolutePath (Join-Path $env:PANCODE_HOME.Trim() "state")
			} else {
				$localBase = if ($env:LOCALAPPDATA -and $env:LOCALAPPDATA.Trim()) { $env:LOCALAPPDATA.Trim() } else { Join-Path $env:USERPROFILE "AppData\Local" }
				Get-AbsolutePath (Join-Path $localBase "pancode\state")
			}
			$winManifestPath = Join-Path $ptStateDir "gui\background\windows.json"
			$winLaunchPs1 = $null
			if (Test-Path -LiteralPath $winManifestPath -PathType Leaf) {
				try {
					$winManifest = Get-Content -LiteralPath $winManifestPath -Raw | ConvertFrom-Json
					if ($winManifest -and $winManifest.appDirectory) {
						$candLaunch = Join-Path ([string]$winManifest.appDirectory) "launch.ps1"
						if (Test-Path -LiteralPath $candLaunch -PathType Leaf) { $winLaunchPs1 = $candLaunch }
					}
				} catch {
					# Unreadable launcher manifest falls back to running PanCode in this terminal.
				}
			}
			if ($winLaunchPs1) {
				$psExe = if (Test-Path -LiteralPath (Join-Path $PSHOME "powershell.exe") -PathType Leaf) { Join-Path $PSHOME "powershell.exe" } else { "powershell.exe" }
				try {
					$launchProc = Start-Process -FilePath $psExe -ArgumentList @("-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-ExecutionPolicy", "Bypass", "-File", $winLaunchPs1) -WindowStyle Hidden -Wait -PassThru -ErrorAction Stop
					if ($launchProc -and $launchProc.ExitCode -eq 0) { $windowOpened = $true }
				} catch {
					# Launcher failure falls back to running PanCode in this terminal.
				}
			}
			if (-not $windowOpened) {
				& $launcher
			}
		} else {
			Write-Host "Run: $run"
		}
	} elseif ($launchMode -eq "next") {
		# The installed binary computes the next step for this home: found keys and servers, or the route in use.
		$next = try { Invoke-NativeCapture $node @($entry, "setup", "--next") } catch { $null }
		if ($next -and $next.ExitCode -eq 0 -and $next.StdOut) {
			Write-Host ($next.StdOut.TrimEnd([char[]]"`r`n"))
		} else { Write-Host "Run: $run" }
		if ($installGui -ne "0") { Write-Host "Web view: $run gui (or /web inside a session)" }
		# Last, so the command a user copies from the bottom is one that runs as printed.
		if (-not $onCurrentPath) { Write-Host "$binDir is not on this terminal's PATH. Until it is, run: $run" }
	}
}

# Set only when PowerShell runs this file with -File; `irm | iex` and a script block leave it empty.
$InvokedAsFile = [bool]$MyInvocation.MyCommand.Path
try {
	Install-Pancode -Options ([pscustomobject]@{
		Version = $Version; Channel = $Channel; Bundle = $Bundle
		InstallDir = $InstallDir; BinDir = $BinDir; IncludeClaudeSdk = [bool]$IncludeClaudeSdk; ModifyPath = [bool]$ModifyPath
		NoModifyPath = [bool]$NoModifyPath; NoAutoUpdate = [bool]$NoAutoUpdate; AutoUpdate = [bool]$AutoUpdate; Rollback = [bool]$Rollback; PantermOnly = [bool]$PantermOnly
		LeavePrerelease = [bool]$LeavePrerelease; NoPostInstall = [bool]$NoPostInstall; Gui = [bool]$Gui; NoGui = [bool]$NoGui
		Yes = [bool]$Yes; Force = [bool]$Force; DryRun = [bool]$DryRun
	})
} catch {
	# An installer refusal is one line with its fix, as on Linux; anything else keeps its position for a bug report.
	$message = $_.Exception.Message
	if (-not $message.StartsWith("[install] error:")) { $message = "[install] error: $message`n$($_.InvocationInfo.PositionMessage)" }
	[Console]::Error.WriteLine($message)
	# A file run reports failure through its exit code; under `irm | iex`, exit would close the caller's shell.
	if ($InvokedAsFile) { exit 1 }
}
