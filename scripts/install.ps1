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
# SHA256SUMS from GitHub, downloads the win-x64 bundle, verifies
# its SHA-256, and adds the launcher to the user PATH and the current
# PowerShell session on interactive installs by default. Use -NoModifyPath
# (or PANCODE_MODIFY_PATH=0) to opt out; non-interactive installs keep PATH
# unchanged unless -ModifyPath (or PANCODE_MODIFY_PATH=1).
# PANCODE_RELEASE_MIRROR names a mirror laid out as
# <base>/channel/latest and <base>/v<version>/<release asset>.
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
	[switch]$LeavePrerelease,
	[switch]$NoPostInstall,
	[switch]$Gui,
	[switch]$NoGui,
	[switch]$Yes,
	[switch]$Force,
	[switch]$DryRun,
	[switch]$PlainWindows
)

function Install-Pancode {
	param($Options, $Resume = $null)
	$ErrorActionPreference = "Stop"
	$ProgressPreference = "SilentlyContinue"
	# Windows PowerShell 5.1 defaults to TLS 1.0, which GitHub refuses.
	[Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12

	$PackageName = "@panmorphic/pancode"
	# The npm name up to 0.9.14. Bundles still carry it inside, because the installer of 0.9.14 refuses any other.
	$OldPackageName = "@panstudio/pancode"
	$LauncherMark = "# pancode-installer launcher"
	$mirror = if ($env:PANCODE_RELEASE_MIRROR) { $env:PANCODE_RELEASE_MIRROR.TrimEnd("/") } else { "" }
	$ReleaseBase = if ($mirror) { $mirror } else { "https://github.com/panmorphic/pancode/releases/download" }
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

	if ($Options.Channel -ne "latest") { Fail "-Channel must be latest, got '$($Options.Channel)'" }
	if ($env:PANCODE_MODIFY_PATH -and $env:PANCODE_MODIFY_PATH -notin @("0", "1")) { Fail "PANCODE_MODIFY_PATH must be 1 or 0, got '$($env:PANCODE_MODIFY_PATH)'" }
	if ($env:PANCODE_INSTALL_GUI -and $env:PANCODE_INSTALL_GUI -notin @("0", "1")) { Fail "PANCODE_INSTALL_GUI must be 1 or 0, got '$($env:PANCODE_INSTALL_GUI)'" }
	$installGui = if ($Options.NoGui) { "0" } elseif ($Options.Gui) { "1" } elseif ($env:PANCODE_INSTALL_GUI) { $env:PANCODE_INSTALL_GUI } else { "ask" }
	$modifyPath = if ($Options.NoModifyPath) { $false } elseif ($Options.ModifyPath) { $true } elseif ($env:PANCODE_MODIFY_PATH -in @("0", "1")) { $env:PANCODE_MODIFY_PATH -eq "1" } else { Test-InteractiveTerminal }
	$spec = $Options.Channel
	if ($Options.Version) {
		$v = $Options.Version -replace "^v(?=\d)", ""
		if ($v -notmatch "^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$" -and $v -ne "latest") {
			Fail "invalid -Version '$($Options.Version)'; use an exact version such as 0.9.0, or latest"
		}
		$spec = $v
	}

	if ($Options.LeavePrerelease -and $spec -ne "latest") { Fail "-LeavePrerelease only moves to the latest channel, not $spec" }
	if ($Options.Bundle -and $Options.IncludeClaudeSdk) { Fail "-IncludeClaudeSdk installs the Claude Agent SDK from npm, and a -Bundle install makes no network call; install without it, then run 'pancode programs install claude-sdk' when online" }

	$arch = if ($env:PROCESSOR_ARCHITEW6432) { $env:PROCESSOR_ARCHITEW6432 } else { $env:PROCESSOR_ARCHITECTURE }
	if ($arch -ne "AMD64") { Fail "no PanCode bundle for Windows on $arch; the bundle covers Windows x64. Install Node.js 24.7.0 or newer (on Node 26, 26.15.1 or newer) yourself, then: npm install -g $PackageName" }
	$build = "win-x64"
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
	$pantermDataRoot = Get-PancodeDataDir
	function Test-PantermAlreadyInstalled([string]$Dir, [string]$BinName, [string]$ExpectedArchiveSha) {
		$receiptPath = Join-Path $Dir "pancode-install.json"
		$binPath = Join-Path $Dir $BinName
		if (-not (Test-Path -LiteralPath $receiptPath) -or -not (Test-Path -LiteralPath $binPath)) { return $false }
		try {
			$receipt = Get-Content -LiteralPath $receiptPath -Raw | ConvertFrom-Json
			if (-not $receipt -or [int]$receipt.schema -ne 1 -or $receipt.owner -ne "pancode" -or $receipt.id -ne "panterm") { return $false }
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
	$manifestFile = Join-Path $installRoot "install.json"

	function Get-WslSystemPaths {
		$sysDir = [Environment]::SystemDirectory
		$wslExe = Join-Path $sysDir "wsl.exe"
		$dismExe = Join-Path $sysDir "dism.exe"
		$psExe = Join-Path $sysDir "WindowsPowerShell\v1.0\powershell.exe"
		return [pscustomobject]@{
			SystemDir = $sysDir
			WslExe = $wslExe
			WslExists = [bool](Test-Path -LiteralPath $wslExe)
			DismExe = $dismExe
			DismExists = [bool](Test-Path -LiteralPath $dismExe)
			PowerShellExe = $psExe
			PowerShellExists = [bool](Test-Path -LiteralPath $psExe)
		}
	}

	function Get-WslHostFacts {
		$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
		$isAdmin = [bool]([Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator))
		$is64BitProcess = [Environment]::Is64BitProcess
		$currentSid = if ($null -ne $identity.User) { [string]$identity.User.Value } else { "" }

		$buildNumber = 0
		$productType = 0
		$lastBootUpTimeUtc = $null
		try {
			$os = Get-CimInstance -ClassName Win32_OperatingSystem -ErrorAction Stop
			if ($null -ne $os) {
				if ($null -ne $os.BuildNumber) { $buildNumber = [int]$os.BuildNumber }
				if ($null -ne $os.ProductType) { $productType = [int]$os.ProductType }
				if ($os.LastBootUpTime -is [datetime]) { $lastBootUpTimeUtc = $os.LastBootUpTime.ToUniversalTime() }
			}
		} catch {}

		$partOfDomain = $false
		$hypervisorPresent = $false
		try {
			$cs = Get-CimInstance -ClassName Win32_ComputerSystem -ErrorAction Stop
			if ($null -ne $cs) {
				if ($null -ne $cs.PartOfDomain) { $partOfDomain = [bool]$cs.PartOfDomain }
				if ($null -ne $cs.HypervisorPresent) { $hypervisorPresent = [bool]$cs.HypervisorPresent }
			}
		} catch {}

		$virtFirmware = $null
		$slatEnabled = $null
		$vmMonitorMode = $null
		try {
			$cpus = @(Get-CimInstance -ClassName Win32_Processor -ErrorAction Stop)
			foreach ($cpu in $cpus) {
				if ($null -ne $cpu.VirtualizationFirmwareEnabled -and $virtFirmware -ne $false) {
					$virtFirmware = [bool]$cpu.VirtualizationFirmwareEnabled
				}
				if ($null -ne $cpu.SecondLevelAddressTranslationExtensions -and $slatEnabled -ne $false) {
					$slatEnabled = [bool]$cpu.SecondLevelAddressTranslationExtensions
				}
				if ($null -ne $cpu.VMMonitorModeExtensions -and $vmMonitorMode -ne $false) {
					$vmMonitorMode = [bool]$cpu.VMMonitorModeExtensions
				}
			}
		} catch {}

		$vmPlatformState = 4
		$wslFeatureState = 4
		try {
			$features = @(Get-CimInstance -ClassName Win32_OptionalFeature -Filter "Name='VirtualMachinePlatform' OR Name='Microsoft-Windows-Subsystem-Linux'" -ErrorAction Stop)
			foreach ($feat in $features) {
				if ($feat.Name -eq "VirtualMachinePlatform" -and $null -ne $feat.InstallState) {
					$vmPlatformState = [int]$feat.InstallState
				} elseif ($feat.Name -eq "Microsoft-Windows-Subsystem-Linux" -and $null -ne $feat.InstallState) {
					$wslFeatureState = [int]$feat.InstallState
				}
			}
		} catch {}

		$policyState = @{ Denied = $false }
		function Test-PolicyAccessDenied($ErrRecord) {
			if ($null -eq $ErrRecord -or $null -eq $ErrRecord.Exception) { return $false }
			$ex = $ErrRecord.Exception
			while ($null -ne $ex) {
				if ($ex -is [System.Security.SecurityException] -or $ex -is [System.UnauthorizedAccessException]) { return $true }
				$ex = $ex.InnerException
			}
			return $false
		}
		function Get-PolicyRegValue([string]$KeyPath, [string]$ValueName) {
			try {
				$props = Get-ItemProperty -LiteralPath $KeyPath -Name $ValueName -ErrorAction Stop
				if ($null -ne $props -and $props.PSObject.Properties.Match($ValueName).Count -gt 0) {
					return $props.$ValueName
				}
			} catch {
				if (Test-PolicyAccessDenied $_) { $policyState.Denied = $true }
			}
			return $null
		}
		function Test-PolicyRegIntEquals([string]$KeyPath, [string]$ValueName, [int]$Expected) {
			$val = Get-PolicyRegValue $KeyPath $ValueName
			if ($null -eq $val) { return $false }
			try { return ([int]$val -eq $Expected) } catch { return $false }
		}

		$mdmEnrolled = $false
		try {
			$enrollRoot = Get-Item -LiteralPath "HKLM:\SOFTWARE\Microsoft\Enrollments" -ErrorAction Stop
			try {
				foreach ($subName in @($enrollRoot.GetSubKeyNames())) {
					try {
						$subPath = Join-Path "HKLM:\SOFTWARE\Microsoft\Enrollments" $subName
						$subProps = Get-ItemProperty -LiteralPath $subPath -ErrorAction Stop
						$hasState = ($subProps.PSObject.Properties.Match("EnrollmentState").Count -gt 0) -and ($null -ne $subProps.EnrollmentState)
						if ($hasState -and ([int]$subProps.EnrollmentState -eq 1)) {
							$hasUpn = ($subProps.PSObject.Properties.Match("UPN").Count -gt 0) -and (-not [string]::IsNullOrWhiteSpace([string]$subProps.UPN))
							$hasType = ($subProps.PSObject.Properties.Match("EnrollmentType").Count -gt 0) -and ($null -ne $subProps.EnrollmentType) -and (@(6, 13) -contains [int]$subProps.EnrollmentType)
							if ($hasUpn -or $hasType) {
								$mdmEnrolled = $true
								break
							}
						}
					} catch {}
				}
			} finally {
				try { $enrollRoot.Close() } catch {}
			}
		} catch {
			if (Test-PolicyAccessDenied $_) { $policyState.Denied = $true }
		}

		$wslPolicyBlocked = (
			(Test-PolicyRegIntEquals "HKLM:\SOFTWARE\Policies\Microsoft\Windows\WSL" "AllowWSL" 0) -or
			(Test-PolicyRegIntEquals "HKLM:\SOFTWARE\Policies\Microsoft\Windows\WSL" "AllowInboxWSL" 0) -or
			(Test-PolicyRegIntEquals "HKLM:\SOFTWARE\Microsoft\PolicyManager\current\device\WSL" "AllowWSL" 0) -or
			(Test-PolicyRegIntEquals "HKLM:\SOFTWARE\Microsoft\PolicyManager\current\device\WSL" "AllowInboxWSL" 0)
		)
		$storePolicyBlocked = (
			(Test-PolicyRegIntEquals "HKLM:\SOFTWARE\Policies\Microsoft\WindowsStore" "RemoveWindowsStore" 1) -or
			(Test-PolicyRegIntEquals "HKLM:\SOFTWARE\Policies\Microsoft\WindowsStore" "DisableStoreApps" 1) -or
			(Test-PolicyRegIntEquals "HKCU:\SOFTWARE\Policies\Microsoft\WindowsStore" "RemoveWindowsStore" 1) -or
			(Test-PolicyRegIntEquals "HKCU:\SOFTWARE\Policies\Microsoft\WindowsStore" "DisableStoreApps" 1)
		)
		$optionalFeaturePolicyBlocked = (
			Test-PolicyRegIntEquals "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\Programs" "NoWindowsFeatures" 1
		)
		$wuBlocked = (
			(Test-PolicyRegIntEquals "HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate" "DoNotConnectToWindowsUpdateInternetLocations" 1) -or
			(Test-PolicyRegIntEquals "HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU" "UseWUServer" 1)
		)
		$runOnceBlocked = (
			(Test-PolicyRegIntEquals "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\Explorer" "DisableCurrentUserRunOnce" 1) -or
			(Test-PolicyRegIntEquals "HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\Explorer" "DisableCurrentUserRunOnce" 1)
		)

		$executionPolicyBlocked = $false
		foreach ($epScope in @("MachinePolicy", "UserPolicy")) {
			try {
				$epVal = [string](Get-ExecutionPolicy -Scope $epScope -ErrorAction Stop)
				if (@("Restricted", "AllSigned") -contains $epVal) { $executionPolicyBlocked = $true }
			} catch {
				if (Test-PolicyAccessDenied $_) { $policyState.Denied = $true }
			}
		}

		$lxssList = New-Object System.Collections.Generic.List[string]
		try {
			$lxssRoot = Get-Item -LiteralPath "HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss" -ErrorAction Stop
			try {
				foreach ($subName in @($lxssRoot.GetSubKeyNames())) {
					try {
						$subPath = Join-Path "HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss" $subName
						$subProps = Get-ItemProperty -LiteralPath $subPath -Name "DistributionName" -ErrorAction Stop
						if ($subProps.PSObject.Properties.Match("DistributionName").Count -gt 0 -and -not [string]::IsNullOrWhiteSpace([string]$subProps.DistributionName)) {
							[void]$lxssList.Add(([string]$subProps.DistributionName).Trim())
						}
					} catch {}
				}
			} finally {
				try { $lxssRoot.Close() } catch {}
			}
		} catch {}

		return [pscustomobject]@{
			IsAdmin = $isAdmin
			Is64BitProcess = $is64BitProcess
			CurrentSid = $currentSid
			BuildNumber = $buildNumber
			ProductType = $productType
			LastBootUpTimeUtc = $lastBootUpTimeUtc
			PartOfDomain = $partOfDomain
			HypervisorPresent = $hypervisorPresent
			VirtualizationFirmwareEnabled = $virtFirmware
			SlatEnabled = $slatEnabled
			VmMonitorMode = $vmMonitorMode
			VmPlatformState = $vmPlatformState
			WslFeatureState = $wslFeatureState
			PolicyReadDenied = [bool]$policyState.Denied
			MdmEnrolled = $mdmEnrolled
			WslPolicyBlocked = $wslPolicyBlocked
			StorePolicyBlocked = $storePolicyBlocked
			OptionalFeaturePolicyBlocked = $optionalFeaturePolicyBlocked
			WuBlocked = $wuBlocked
			RunOnceBlocked = $runOnceBlocked
			ExecutionPolicyBlocked = $executionPolicyBlocked
			LxssDistroNames = [string[]]$lxssList.ToArray()
		}
	}

	function Invoke-WslProcess([string]$FilePath, [string[]]$ArgumentList, [byte[]]$InputBytes = $null, [int]$TimeoutMs = 15000, [switch]$Interactive) {
		function Format-Win32Arg([string]$Arg) {
			if ($null -eq $Arg -or $Arg.Length -eq 0) { return '""' }
			if ($Arg -notmatch '[\s"]') { return $Arg }
			$escaped = [regex]::Replace($Arg, '(\\*)"', '$1$1\"')
			$escaped = [regex]::Replace($escaped, '(\\+)$', '$1$1')
			return '"' + $escaped + '"'
		}

		$quotedArgs = New-Object System.Collections.Generic.List[string]
		if ($null -ne $ArgumentList) {
			foreach ($a in $ArgumentList) {
				[void]$quotedArgs.Add((Format-Win32Arg ([string]$a)))
			}
		}

		if ($Interactive) {
			$psi = New-Object System.Diagnostics.ProcessStartInfo
			$psi.FileName = $FilePath
			$psi.Arguments = [string]::Join(" ", $quotedArgs.ToArray())
			$psi.UseShellExecute = $false
			$psi.CreateNoWindow = $false
			$psi.WorkingDirectory = [Environment]::SystemDirectory
			$psi.RedirectStandardInput = $false
			$psi.RedirectStandardOutput = $false
			$psi.RedirectStandardError = $false
			$psi.EnvironmentVariables["WSL_UTF8"] = "1"

			$p = New-Object System.Diagnostics.Process
			$p.StartInfo = $psi
			$exitCode = -1
			try {
				[void]$p.Start()
				$p.WaitForExit()
				$exitCode = [int]$p.ExitCode
			} finally {
				try { $p.Dispose() } catch {}
			}
			return [pscustomobject]@{
				ExitCode = $exitCode
				StdOutBytes = [byte[]]@()
				StdErrBytes = [byte[]]@()
				TimedOut = $false
			}
		}

		$psi = New-Object System.Diagnostics.ProcessStartInfo
		$psi.FileName = $FilePath
		$psi.Arguments = [string]::Join(" ", $quotedArgs.ToArray())
		$psi.UseShellExecute = $false
		$psi.CreateNoWindow = $true
		$psi.WorkingDirectory = [Environment]::SystemDirectory
		$psi.RedirectStandardInput = $true
		$psi.RedirectStandardOutput = $true
		$psi.RedirectStandardError = $true
		$psi.EnvironmentVariables["WSL_UTF8"] = "1"

		$p = New-Object System.Diagnostics.Process
		$p.StartInfo = $psi
		$outStream = New-Object System.IO.MemoryStream
		$errStream = New-Object System.IO.MemoryStream
		$timedOut = $false
		$exitCode = -1
		$outBytes = [byte[]]@()
		$errBytes = [byte[]]@()
		try {
			[void]$p.Start()
			$outTask = $p.StandardOutput.BaseStream.CopyToAsync($outStream)
			$errTask = $p.StandardError.BaseStream.CopyToAsync($errStream)
			if ($null -ne $InputBytes -and $InputBytes.Length -gt 0) {
				try {
					$p.StandardInput.BaseStream.Write($InputBytes, 0, $InputBytes.Length)
					$p.StandardInput.BaseStream.Flush()
				} catch {}
			}
			try { $p.StandardInput.Close() } catch {}

			$exited = $p.WaitForExit($TimeoutMs)
			if (-not $exited) {
				$timedOut = $true
				try { $p.Kill() } catch {}
				try { [void]$p.WaitForExit(3000) } catch {}
			} else {
				$exitCode = [int]$p.ExitCode
			}
			try { [void]$outTask.Wait(3000) } catch {}
			try { [void]$errTask.Wait(3000) } catch {}
			$outBytes = $outStream.ToArray()
			$errBytes = $errStream.ToArray()
		} finally {
			try { $p.Dispose() } catch {}
			try { $outStream.Dispose() } catch {}
			try { $errStream.Dispose() } catch {}
		}
		return [pscustomobject]@{
			ExitCode = $exitCode
			StdOutBytes = $outBytes
			StdErrBytes = $errBytes
			TimedOut = $timedOut
		}
	}

	function Read-WslPrompt([string]$PromptText) {
		return (Read-Host $PromptText)
	}

	function ConvertFrom-WslBytes([byte[]]$Bytes) {
		if ($null -eq $Bytes -or $Bytes.Length -eq 0) { return "" }
		$text = ""
		if ($Bytes.Length -ge 2 -and $Bytes[0] -eq 0xFF -and $Bytes[1] -eq 0xFE) {
			$text = [Text.Encoding]::Unicode.GetString($Bytes, 2, $Bytes.Length - 2)
		} elseif ($Bytes.Length -ge 2 -and $Bytes[0] -eq 0xFE -and $Bytes[1] -eq 0xFF) {
			$text = [Text.Encoding]::BigEndianUnicode.GetString($Bytes, 2, $Bytes.Length - 2)
		} else {
			$isUtf16Le = $false
			if ($Bytes.Length -ge 2 -and ($Bytes.Length % 2) -eq 0) {
				$pairs = [Math]::Min([int]($Bytes.Length / 2), 64)
				$oddNuls = 0
				$evenNonNuls = 0
				for ($i = 0; $i -lt $pairs; $i++) {
					if ($Bytes[$i * 2] -ne 0) { $evenNonNuls++ }
					if ($Bytes[$i * 2 + 1] -eq 0) { $oddNuls++ }
				}
				if ($evenNonNuls -gt 0 -and ($oddNuls * 2) -ge $pairs) {
					$isUtf16Le = $true
				}
			}
			if ($isUtf16Le) {
				$text = [Text.Encoding]::Unicode.GetString($Bytes)
			} else {
				$utf8 = [Text.UTF8Encoding]::new($false, $false)
				$text = $utf8.GetString($Bytes)
			}
		}
		if ($text.Length -gt 0 -and $text[0] -eq [char]0xFEFF) {
			$text = $text.Substring(1)
		}
		$text = $text.Replace("`0", "").Replace("`r", "")
		return $text
	}

	function Parse-WslInventory([string]$VerboseText, [string]$QuietText, [string[]]$LxssNames, [int]$VerboseExit, [int]$QuietExit) {
		$namePattern = '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'
		$utilityPattern = '^(?i)(docker-desktop.*|rancher-desktop.*|podman.*|k3s.*)$'
		$rowPattern = '^\s*(\*)?\s*([A-Za-z0-9][A-Za-z0-9._-]{0,63})\s+.+\s+([12])\s*$'

		$lxssClean = New-Object System.Collections.Generic.List[string]
		$lxssSet = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
		if ($null -ne $LxssNames) {
			foreach ($n in $LxssNames) {
				if (-not [string]::IsNullOrWhiteSpace($n)) {
					$trimmed = $n.Trim()
					if ($lxssSet.Add($trimmed)) { [void]$lxssClean.Add($trimmed) }
				}
			}
		}

		$quietNames = New-Object System.Collections.Generic.List[string]
		$quietSet = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
		$hasAmbiguous = $false
		$qText = if ($null -eq $QuietText) { "" } else { $QuietText }
		foreach ($rawLine in ($qText -split "`n")) {
			$line = $rawLine.Trim()
			if ($line.Length -eq 0) { continue }
			if ($line -notmatch $namePattern) {
				$hasAmbiguous = $true
				continue
			}
			if (-not $quietSet.Add($line)) {
				$hasAmbiguous = $true
				continue
			}
			[void]$quietNames.Add($line)
		}

		$verboseRows = New-Object System.Collections.Generic.List[object]
		$verboseSet = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
		$vText = if ($null -eq $VerboseText) { "" } else { $VerboseText }
		$vLines = New-Object System.Collections.Generic.List[string]
		foreach ($rawLine in ($vText -split "`n")) {
			if (-not [string]::IsNullOrWhiteSpace($rawLine)) { [void]$vLines.Add($rawLine) }
		}

		$anyVerboseRowMatch = $false
		foreach ($vl in $vLines) {
			if ($vl -match $rowPattern) { $anyVerboseRowMatch = $true; break }
		}

		$isCorroboratedEmpty = (
			$VerboseExit -eq 0 -and
			$QuietExit -eq 0 -and
			-not $hasAmbiguous -and
			$quietNames.Count -eq 0 -and
			$lxssClean.Count -eq 0 -and
			-not $anyVerboseRowMatch
		)
		$isEmptyBanner = ($vLines.Count -gt 0 -and ($vLines[0] -match '(?i)has no installed distributions'))
		if ($isCorroboratedEmpty) {
			# Localized or English empty banner corroborated by empty quiet output and empty Lxss registry.
		} elseif ($isEmptyBanner) {
			if ($quietNames.Count -gt 0 -or $lxssClean.Count -gt 0) {
				$hasAmbiguous = $true
			}
		} elseif ($vLines.Count -eq 1) {
			if ($anyVerboseRowMatch -or $vLines[0] -notmatch '^\s*[^\s:\.]+\s+[^\s:\.]+\s+[^\s:\.]+\s*$') {
				$hasAmbiguous = $true
			}
		} elseif ($vLines.Count -gt 1) {
			if ($vLines[0] -match $rowPattern) {
				$hasAmbiguous = $true
			}
			for ($i = 1; $i -lt $vLines.Count; $i++) {
				$rowLine = $vLines[$i]
				if ($rowLine -match $rowPattern) {
					$isDef = ($Matches[1] -eq "*")
					$dName = $Matches[2]
					$dVer = [int]$Matches[3]
					if (-not $verboseSet.Add($dName)) {
						$hasAmbiguous = $true
						continue
					}
					[void]$verboseRows.Add([pscustomobject]@{
						Name = $dName
						Version = $dVer
						IsDefault = $isDef
						IsUtility = [bool]($dName -match $utilityPattern)
					})
				} else {
					$hasAmbiguous = $true
				}
			}
		}

		$setsDisagree = $false
		if ($verboseSet.Count -ne $quietSet.Count) {
			$setsDisagree = $true
		} else {
			foreach ($n in $verboseSet) {
				if (-not $quietSet.Contains($n)) { $setsDisagree = $true; break }
			}
		}
		if ($lxssSet.Count -gt 0) {
			if ($lxssSet.Count -ne $verboseSet.Count) {
				$setsDisagree = $true
			} else {
				foreach ($n in $lxssSet) {
					if (-not $verboseSet.Contains($n)) { $setsDisagree = $true; break }
				}
			}
		}

		$allDistros = @($verboseRows.ToArray())
		$hasAny = ($allDistros.Count -gt 0 -or $quietNames.Count -gt 0 -or $lxssClean.Count -gt 0)

		$status = "ok"
		if ($VerboseExit -ne 0 -or $QuietExit -ne 0) {
			$status = "error"
		} elseif ($hasAmbiguous -or $setsDisagree) {
			$status = "ambiguous"
		} elseif ($quietNames.Count -eq 0 -and $verboseRows.Count -eq 0 -and $lxssClean.Count -eq 0) {
			$status = "empty"
		}

		$eligibleList = New-Object System.Collections.Generic.List[object]
		if ($status -eq "ok") {
			foreach ($d in $allDistros) {
				if (-not $d.IsUtility -and $d.Version -eq 2 -and $d.IsDefault) { [void]$eligibleList.Add($d) }
			}
			foreach ($d in $allDistros) {
				if (-not $d.IsUtility -and $d.Version -eq 2 -and -not $d.IsDefault) { [void]$eligibleList.Add($d) }
			}
		}
		$nonUtility = @($allDistros | Where-Object { -not $_.IsUtility })
		$hasUtilityOnly = ($allDistros.Count -gt 0 -and $nonUtility.Count -eq 0)
		$hasV1Only = ($nonUtility.Count -gt 0 -and (@($nonUtility | Where-Object { $_.Version -eq 2 }).Count -eq 0))

		return [pscustomobject]@{
			Status = $status
			EligibleV2 = @($eligibleList.ToArray())
			AllDistros = $allDistros
			HasV1Only = $hasV1Only
			HasUtilityOnly = $hasUtilityOnly
			HasAnyRegistration = $hasAny
		}
	}

	function Get-WslInventory($Paths, $Facts) {
		$lxssNames = if ($null -ne $Facts -and $null -ne $Facts.LxssDistroNames) { [string[]]@($Facts.LxssDistroNames) } else { [string[]]@() }
		if (-not $Paths.WslExists) {
			if ($lxssNames.Count -eq 0) {
				return [pscustomobject]@{
					Status = "empty"
					EligibleV2 = @()
					AllDistros = @()
					HasV1Only = $false
					HasUtilityOnly = $false
					HasAnyRegistration = $false
				}
			}
			return [pscustomobject]@{
				Status = "ambiguous"
				EligibleV2 = @()
				AllDistros = @()
				HasV1Only = $false
				HasUtilityOnly = $false
				HasAnyRegistration = $true
			}
		}
		try {
			$vRes = Invoke-WslProcess -FilePath $Paths.WslExe -ArgumentList @("--list", "--verbose") -TimeoutMs 15000
			$qRes = Invoke-WslProcess -FilePath $Paths.WslExe -ArgumentList @("--list", "--quiet") -TimeoutMs 15000
		} catch {
			return [pscustomobject]@{
				Status = "error"
				EligibleV2 = @()
				AllDistros = @()
				HasV1Only = $false
				HasUtilityOnly = $false
				HasAnyRegistration = ($lxssNames.Count -gt 0)
			}
		}
		if ($vRes.TimedOut -or $qRes.TimedOut) {
			return [pscustomobject]@{
				Status = "error"
				EligibleV2 = @()
				AllDistros = @()
				HasV1Only = $false
				HasUtilityOnly = $false
				HasAnyRegistration = ($lxssNames.Count -gt 0)
			}
		}
		$vText = ConvertFrom-WslBytes $vRes.StdOutBytes
		$vErr = ConvertFrom-WslBytes $vRes.StdErrBytes
		$qText = ConvertFrom-WslBytes $qRes.StdOutBytes
		$qErr = ConvertFrom-WslBytes $qRes.StdErrBytes
		$parsed = Parse-WslInventory -VerboseText $vText -QuietText $qText -LxssNames $lxssNames -VerboseExit $vRes.ExitCode -QuietExit $qRes.ExitCode
		if ($vRes.ExitCode -ne 0 -or $qRes.ExitCode -ne 0) {
			if ($lxssNames.Count -gt 0) {
				return [pscustomobject]@{
					Status = "ambiguous"
					EligibleV2 = @()
					AllDistros = @()
					HasV1Only = $false
					HasUtilityOnly = $false
					HasAnyRegistration = $true
				}
			}
			$inboxStubDisabled = ($null -ne $Facts) -and (
				($Facts.VmPlatformState -eq 2) -or
				($Facts.VmPlatformState -ne 1 -and $Facts.WslFeatureState -eq 2)
			)
			$hasParsedRow = ($parsed.AllDistros.Count -gt 0) -or $parsed.HasAnyRegistration
			if (-not $hasParsedRow) {
				$stubRowPattern = '^\s*(\*)?\s*([A-Za-z0-9][A-Za-z0-9._-]{0,63})\s+.+\s+([12])\s*$'
				foreach ($rl in ($vText -split "`n")) {
					if ($rl -match $stubRowPattern) { $hasParsedRow = $true; break }
				}
			}
			if (-not $hasParsedRow) {
				$stubNamePattern = '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'
				foreach ($ql in ($qText -split "`n")) {
					$qt = $ql.Trim()
					if ($qt.Length -gt 0 -and $qt -match $stubNamePattern) { $hasParsedRow = $true; break }
				}
			}
			$combinedEmptyMsg = ($vText + "`n" + $vErr + "`n" + $qText + "`n" + $qErr)
			if (-not $hasParsedRow -and ($inboxStubDisabled -or ($combinedEmptyMsg -match 'WSL_E_DEFAULT_DISTRO_NOT_FOUND|has no installed distributions'))) {
				return [pscustomobject]@{
					Status = "empty"
					EligibleV2 = @()
					AllDistros = @()
					HasV1Only = $false
					HasUtilityOnly = $false
					HasAnyRegistration = $false
				}
			}
		}
		return $parsed
	}

	function Test-WslOfferEligible($Options, $InstallRoot, $BinDir, $ManifestFile) {
		if ($Options.PlainWindows -or $Options.Yes -or $Options.Bundle -or $Options.Rollback -or $Options.DryRun -or $Options.LeavePrerelease) { return $false }
		if ([bool]$Options.InstallDir -or [bool]$Options.BinDir) { return $false }
		if ([bool]$env:PANCODE_HOME -or [bool]$env:PANCODE_CONFIG_DIR -or [bool]$env:PANCODE_DATA_DIR -or [bool]$env:PANCODE_STATE_DIR -or [bool]$env:PANCODE_CACHE_DIR) { return $false }
		if (-not (Test-DesktopSession)) { return $false }
		if ($null -ne $PSSenderInfo -or $Host.Name -eq "ServerRemoteHost") { return $false }
		if (-not [Environment]::Is64BitProcess) { return $false }
		if ($ManifestFile -and (Test-Path -LiteralPath $ManifestFile)) { return $false }
		if ($InstallRoot) {
			if (Test-Path -LiteralPath (Join-Path $InstallRoot ".installer-owner")) { return $false }
			if (Test-Path -LiteralPath (Join-Path $InstallRoot ".install-lock")) { return $false }
		}
		return $true
	}

	function Resolve-WslCapabilityPlan($Facts, $Inventory, $Paths, [string]$Mirror, [bool]$WslStatusReady) {
		if ($Facts.IsAdmin) {
			return [pscustomobject]@{ Mode = "native-only"; Reason = "admin"; Distros = @() }
		}
		if ($Facts.BuildNumber -lt 19041 -or $Facts.ProductType -ne 1 -or -not $Facts.Is64BitProcess) {
			return [pscustomobject]@{ Mode = "native-only"; Reason = "unsupported-os"; Distros = @() }
		}
		if ($Facts.WslPolicyBlocked) {
			return [pscustomobject]@{ Mode = "native-only"; Reason = "policy-blocked"; Distros = @() }
		}
		if ($Inventory.Status -eq "ok" -and @($Inventory.EligibleV2).Count -gt 0) {
			return [pscustomobject]@{ Mode = "reuse"; Reason = "existing-v2"; Distros = @($Inventory.EligibleV2) }
		}
		if ($Inventory.HasAnyRegistration) {
			return [pscustomobject]@{ Mode = "native-only"; Reason = "existing-non-v2"; Distros = @() }
		}
		if ($Inventory.Status -ne "empty") {
			return [pscustomobject]@{ Mode = "native-only"; Reason = "inventory-uncertain"; Distros = @() }
		}
		if (-not $Facts.HypervisorPresent -and ($Facts.VirtualizationFirmwareEnabled -ne $true -or $Facts.SlatEnabled -eq $false)) {
			return [pscustomobject]@{ Mode = "native-only"; Reason = "no-virtualization"; Distros = @() }
		}
		if ($Facts.PartOfDomain -or $Facts.MdmEnrolled -or $Facts.PolicyReadDenied -or $Facts.StorePolicyBlocked -or $Facts.OptionalFeaturePolicyBlocked -or $Facts.WuBlocked) {
			return [pscustomobject]@{ Mode = "native-only"; Reason = "managed-or-policy"; Distros = @() }
		}
		if ($Facts.VmPlatformState -eq 1 -and $Paths.WslExists -and $WslStatusReady) {
			return [pscustomobject]@{ Mode = "provision-distro"; Reason = "platform-ready"; Distros = @() }
		}
		if ($Facts.RunOnceBlocked -or $Facts.ExecutionPolicyBlocked -or (-not [string]::IsNullOrWhiteSpace($Mirror)) -or (-not $Paths.WslExists -and -not $Paths.DismExists)) {
			return [pscustomobject]@{ Mode = "native-only"; Reason = "resume-or-tooling-blocked"; Distros = @() }
		}
		return [pscustomobject]@{ Mode = "enable-and-provision"; Reason = "needs-enable"; Distros = @() }
	}

	function Select-WslUserChoice($CapabilityPlan) {
		$nativeChoice = [pscustomobject]@{ Target = "Native"; Distro = $null; Action = "native" }
		Write-Host ""
		Write-Host "Choose how to install PanCode:"
		Write-Host "  1) Linux (WSL 2, recommended): OS sandbox and native workers (when bubblewrap is available)."
		if ($CapabilityPlan.Mode -eq "reuse" -and @($CapabilityPlan.Distros).Count -gt 0) {
			$firstDistro = @($CapabilityPlan.Distros)[0]
			Write-Host "     Reuses existing Linux: $($firstDistro.Name) (WSL 2); your existing Linux and default stay unchanged."
		}
		Write-Host "  2) Plain Windows: no OS sandbox; native workers stay off by default."
		$rawChoice = Read-WslPrompt "Choice [1]"
		if ($null -eq $rawChoice) { return $nativeChoice }
		$choice = $rawChoice.Trim()
		if ($choice -ne "" -and $choice -ne "1") { return $nativeChoice }

		$chosenDistro = $null
		if ($CapabilityPlan.Mode -eq "reuse") {
			$distros = @($CapabilityPlan.Distros)
			if ($distros.Count -eq 0) { return $nativeChoice }
			if ($distros.Count -eq 1) {
				$chosenDistro = [string]$distros[0].Name
			} else {
				Write-Host ""
				Write-Host "Choose an existing Linux (WSL 2) distribution:"
				for ($i = 0; $i -lt $distros.Count; $i++) {
					$tag = if ($i -eq 0) { " (default)" } else { "" }
					Write-Host ("  {0}) {1}{2}" -f ($i + 1), $distros[$i].Name, $tag)
				}
				Write-Host "  W) Plain Windows instead"
				$dRaw = Read-WslPrompt "Distribution [1]"
				if ($null -eq $dRaw) { return $nativeChoice }
				$dChoice = $dRaw.Trim()
				if ($dChoice -eq "") {
					$chosenDistro = [string]$distros[0].Name
				} elseif ($dChoice -match '^\d+$') {
					$idx = [int]$dChoice
					if ($idx -ge 1 -and $idx -le $distros.Count) {
						$chosenDistro = [string]$distros[$idx - 1].Name
					} else {
						return $nativeChoice
					}
				} else {
					return $nativeChoice
				}
			}
		} elseif ($CapabilityPlan.Mode -in @("provision-distro", "enable-and-provision")) {
			Write-Host ""
			Write-Host "Choose a Linux distribution to install:"
			Write-Host "  1) Ubuntu (default)"
			Write-Host "  2) Debian"
			Write-Host "  W) Plain Windows instead"
			$dRaw = Read-WslPrompt "Distribution [1]"
			if ($null -eq $dRaw) { return $nativeChoice }
			$dChoice = $dRaw.Trim()
			if ($dChoice -eq "" -or $dChoice -eq "1") {
				$chosenDistro = "Ubuntu"
			} elseif ($dChoice -eq "2") {
				$chosenDistro = "Debian"
			} else {
				return $nativeChoice
			}
		} else {
			return $nativeChoice
		}

		return [pscustomobject]@{
			Target = "Wsl"
			Distro = $chosenDistro
			Action = $CapabilityPlan.Mode
		}
	}

	function Confirm-WslPreChangeDisclosure($Selection) {
		$isReuse = ($Selection.Action -eq "reuse")
		$distroLabel = if ($Selection.Distro) { [string]$Selection.Distro } else { "Ubuntu" }
		Write-Host ""
		Write-Host "Before continuing with Linux (WSL 2) setup:"
		if ($isReuse) {
			Write-Host "  Download: PanCode and its runtime (~85 MB), desktop window component, and any requested SDK components."
			Write-Host "  Disk space: at least 500 MB free inside Linux ($distroLabel) for PanCode."
			Write-Host "  Permissions and restart: no administrator rights and no restart are needed; your existing Linux ($distroLabel) and default WSL distribution are never converted, replaced, or changed."
		} else {
			Write-Host "  Download: PanCode and its runtime (~85 MB), desktop window component, and any requested SDK components, plus WSL 2 and $distroLabel (~500-700 MB)."
			Write-Host "  Disk space: at least 500 MB free inside Linux for PanCode, plus 2-3 GB free on Windows for $distroLabel."
			Write-Host "  Permissions and restart: only the step turning on Windows WSL features asks for administrator approval via UAC; a restart may be needed, setup resumes automatically on sign-in with a self-cleaning handoff, and you will create a Linux username and password."
		}
		Write-Host "  Separate filesystem: Linux files, settings, credentials, and sessions live in their own WSL Linux filesystem, separate from your Windows user folder; Windows drives stay reachable under /mnt/c."
		$ans = Read-WslPrompt "Continue with Linux (WSL 2) setup? [y/N]"
		if ($null -eq $ans) { return $false }
		return [bool]($ans.Trim() -match '^(?i)y(?:es)?$')
	}
	function Start-WslElevatedFeature([string]$FilePath, [string[]]$ArgumentList) {
		try {
			$proc = Start-Process -FilePath $FilePath -ArgumentList $ArgumentList -WorkingDirectory ([Environment]::SystemDirectory) -Verb RunAs -Wait -PassThru -ErrorAction Stop
			return [pscustomobject]@{
				ExitCode = [int]$proc.ExitCode
				Cancelled = $false
				Error = ""
			}
		} catch {
			$ex = $_.Exception
			while ($null -ne $ex) {
				if ($ex -is [System.ComponentModel.Win32Exception] -and $ex.NativeErrorCode -eq 1223) {
					return [pscustomobject]@{
						ExitCode = -1
						Cancelled = $true
						Error = "UAC cancelled"
					}
				}
				$ex = $ex.InnerException
			}
			return [pscustomobject]@{
				ExitCode = -1
				Cancelled = $false
				Error = ([string]$_.Exception.Message)
			}
		}
	}

	function Get-WslLocalAppDataRoot {
		try {
			$dir = [Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
			if ([string]::IsNullOrWhiteSpace($dir)) { return $null }
			if (-not [IO.Path]::IsPathRooted($dir)) { return $null }
			if ($dir.StartsWith("\\")) { return $null }
			if ($dir -notmatch '^[A-Za-z]:\\') { return $null }
			$full = [IO.Path]::GetFullPath($dir).TrimEnd('\')
			if (-not (Test-Path -LiteralPath $full -PathType Container)) { return $null }
			$root = [IO.Path]::GetPathRoot($full)
			if ([string]::IsNullOrWhiteSpace($root)) { return $null }
			$drive = [IO.DriveInfo]::new($root)
			if ($drive.DriveType -ne [IO.DriveType]::Fixed) { return $null }
			$cur = $full
			while (-not [string]::IsNullOrWhiteSpace($cur)) {
				if (Test-Path -LiteralPath $cur) {
					$attrs = [IO.File]::GetAttributes($cur)
					if (($attrs -band [IO.FileAttributes]::ReparsePoint) -ne 0) { return $null }
				}
				if ($cur.TrimEnd('\') -ieq $root.TrimEnd('\')) { break }
				$parent = [IO.Path]::GetDirectoryName($cur)
				if ([string]::IsNullOrWhiteSpace($parent) -or $parent -ieq $cur) { break }
				$cur = $parent
			}
			return $full
		} catch {
			return $null
		}
	}

	function Get-WslRunOnceValue([string]$Name) {
		if ([string]::IsNullOrWhiteSpace($Name)) { return $null }
		$key = $null
		try {
			$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Software\Microsoft\Windows\CurrentVersion\RunOnce", $false)
			if ($null -eq $key) { return $null }
			$val = $key.GetValue($Name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
			if ($null -eq $val) { return $null }
			return [string]$val
		} catch {
			return $null
		} finally {
			if ($null -ne $key) { try { $key.Dispose() } catch {} }
		}
	}

	function Set-WslRunOnceValue([string]$Name, [string]$Value) {
		$key = $null
		try {
			$key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey("Software\Microsoft\Windows\CurrentVersion\RunOnce")
			if ($null -eq $key) { throw "could not open RunOnce registry key" }
			$key.SetValue($Name, $Value, [Microsoft.Win32.RegistryValueKind]::String)
		} finally {
			if ($null -ne $key) { try { $key.Dispose() } catch {} }
		}
	}

	function Remove-WslRunOnceValue([string]$Name) {
		if ([string]::IsNullOrWhiteSpace($Name)) { return }
		$key = $null
		try {
			$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Software\Microsoft\Windows\CurrentVersion\RunOnce", $true)
			if ($null -ne $key) {
				$key.DeleteValue($Name, $false)
			}
		} catch {
		} finally {
			if ($null -ne $key) { try { $key.Dispose() } catch {} }
		}
	}

	function Clear-WslPriorRunOnceValues {
		$key = $null
		try {
			$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Software\Microsoft\Windows\CurrentVersion\RunOnce", $true)
			if ($null -ne $key) {
				foreach ($valName in @($key.GetValueNames())) {
					if ($valName -cmatch '^PanCode\.WSL\.[0-9a-f]{16}$') {
						$key.DeleteValue($valName, $false)
					}
				}
			}
		} catch {
		} finally {
			if ($null -ne $key) { try { $key.Dispose() } catch {} }
		}
	}

	function Set-WslPrivateDirectoryAcl([string]$Path) {
		$acl = Get-Acl -LiteralPath $Path
		$acl.SetAccessRuleProtection($true, $false)
		foreach ($existing in @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))) {
			[void]$acl.RemoveAccessRule($existing)
		}
		$currentUserSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
		$systemSid = New-Object System.Security.Principal.SecurityIdentifier("S-1-5-18")
		$inherit = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
		$prop = [Security.AccessControl.PropagationFlags]::None
		$rights = [Security.AccessControl.FileSystemRights]::FullControl
		$allow = [Security.AccessControl.AccessControlType]::Allow
		$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($currentUserSid, $rights, $inherit, $prop, $allow)))
		$acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($systemSid, $rights, $inherit, $prop, $allow)))
		Set-Acl -LiteralPath $Path -AclObject $acl
	}

	function Get-WslUrlBytes([string]$Url, [string]$WorkDir, [string]$FileName) {
		$out = Join-Path $WorkDir $FileName
		Get-File $Url $out
		return ,([IO.File]::ReadAllBytes($out))
	}

	function Get-WslBytesSha256([byte[]]$Bytes) {
		$sha = [Security.Cryptography.SHA256]::Create()
		try {
			$hash = $sha.ComputeHash($Bytes)
			return ([BitConverter]::ToString($hash).Replace("-", "").ToLowerInvariant())
		} finally {
			$sha.Dispose()
		}
	}

	function New-WslResumeNonce {
		$bytes = New-Object byte[] 8
		$rng = [Security.Cryptography.RandomNumberGenerator]::Create()
		try {
			$rng.GetBytes($bytes)
		} finally {
			$rng.Dispose()
		}
		return ([BitConverter]::ToString($bytes).Replace("-", "").ToLowerInvariant())
	}

	function Remove-WslResume($Receipt) {
		if ($null -eq $Receipt) { return }
		try {
			if (-not [string]::IsNullOrWhiteSpace($Receipt.RunOnceName)) {
				Remove-WslRunOnceValue -Name ([string]$Receipt.RunOnceName)
			}
		} catch {}
		foreach ($fp in @($Receipt.RunnerPath, $Receipt.StatePath)) {
			try {
				if (-not [string]::IsNullOrWhiteSpace($fp) -and (Test-Path -LiteralPath $fp -PathType Leaf)) {
					$attrs = [IO.File]::GetAttributes($fp)
					if (($attrs -band [IO.FileAttributes]::ReparsePoint) -eq 0) {
						[IO.File]::Delete($fp)
					}
				}
			} catch {}
		}
		try {
			$dirPath = [string]$Receipt.Directory
			if (-not [string]::IsNullOrWhiteSpace($dirPath) -and (Test-Path -LiteralPath $dirPath -PathType Container)) {
				$dAttrs = [IO.File]::GetAttributes($dirPath)
				if (($dAttrs -band [IO.FileAttributes]::ReparsePoint) -eq 0) {
					if (@([IO.Directory]::GetFileSystemEntries($dirPath)).Length -eq 0) {
						[IO.Directory]::Delete($dirPath, $false)
					}
				}
			}
		} catch {}
	}

	function Stage-WslResume($PlanOptions, [string]$TargetDistro, $Facts, $Paths) {
		if ($null -eq $PlanOptions -or $null -eq $Facts -or $null -eq $Paths) { return $null }
		if ($TargetDistro -cnotin @("Ubuntu", "Debian")) { return $null }
		if (-not $Paths.PowerShellExists -or [string]::IsNullOrWhiteSpace($Paths.PowerShellExe)) { return $null }
		if ([string]::IsNullOrWhiteSpace($Facts.CurrentSid)) { return $null }
		if ($Facts.LastBootUpTimeUtc -isnot [datetime]) { return $null }
		$verSpec = [string]$PlanOptions.VersionSpec
		if ($verSpec -cne "latest" -and $verSpec -cnotmatch '^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$') { return $null }
		if ([string]$PlanOptions.Auto -cnotin @("0", "1", "preserve")) { return $null }
		if ([string]$PlanOptions.Gui -cnotin @("0", "1", "ask")) { return $null }

		$localRoot = Get-WslLocalAppDataRoot
		if ([string]::IsNullOrWhiteSpace($localRoot) -or $localRoot -match '["%\r\n\x00]') { return $null }

		$nonce = New-WslResumeNonce
		$dir = Join-Path $localRoot ("pcwsl-" + $nonce)
		if ((Test-Path -LiteralPath $dir) -or $dir -match '["%\r\n\x00]') { return $null }

		$runnerPath = Join-Path $dir "r.ps1"
		$statePath = Join-Path $dir "state.json"
		$runOnceName = "PanCode.WSL." + $nonce
		$receipt = [pscustomobject]@{
			Nonce = $nonce
			RunOnceName = $runOnceName
			Directory = $dir
			RunnerPath = $runnerPath
			StatePath = $statePath
			StateSha256 = ""
		}

		try {
			[void][IO.Directory]::CreateDirectory($dir)
			Set-WslPrivateDirectoryAcl -Path $dir

			$stateObj = [ordered]@{
				schema = 1
				nonce = $nonce
				sid = [string]$Facts.CurrentSid
				createdUtc = (Get-Date).ToUniversalTime().ToString("o")
				bootUtc = $Facts.LastBootUpTimeUtc.ToUniversalTime().ToString("o")
				distro = $TargetDistro
				version = $verSpec
				channel = "latest"
				sdk = [bool]$PlanOptions.IncludeClaudeSdk
				modifyPath = [bool]$PlanOptions.ModifyPath
				auto = [string]$PlanOptions.Auto
				post = [bool]$PlanOptions.Post
				gui = [string]$PlanOptions.Gui
				force = [bool]$PlanOptions.Force
			}
			$stateJson = ($stateObj | ConvertTo-Json -Compress -Depth 2)
			$stateBytes = [Text.UTF8Encoding]::new($false).GetBytes($stateJson)
			if ($stateBytes.Length -eq 0 -or $stateBytes.Length -gt 4096) {
				throw "resume state size out of bounds"
			}
			[IO.File]::WriteAllBytes($statePath, $stateBytes)
			$stateSha = Get-WslBytesSha256 -Bytes $stateBytes
			$receipt.StateSha256 = $stateSha

			$fnBody = (Get-Item Function:\Install-Pancode).ScriptBlock.ToString()
			$runnerLines = @(
				'param([string]$Digest)'
				'function Install-Pancode {'
				$fnBody
				'}'
				'$InvokedAsFile = $true'
				'$exitCode = 0'
				'try {'
				'	$safeOpts = [pscustomobject]@{'
				'		Version = ""; Channel = "latest"; Bundle = ""'
				'		InstallDir = ""; BinDir = ""; IncludeClaudeSdk = $false; ModifyPath = $false'
				'		NoModifyPath = $false; NoAutoUpdate = $false; AutoUpdate = $false; Rollback = $false'
				'		LeavePrerelease = $false; NoPostInstall = $false; Gui = $false; NoGui = $false'
				'		Yes = $false; Force = $false; DryRun = $false; PlainWindows = $false'
				'	}'
				'	Install-Pancode -Options $safeOpts -Resume ([pscustomobject]@{ Directory = $PSScriptRoot; Digest = $Digest })'
				'} catch {'
				'	$message = $_.Exception.Message'
				'	if (-not $message.StartsWith("[install] error:")) { $message = "[install] error: $message`n$($_.InvocationInfo.PositionMessage)" }'
				'	[Console]::Error.WriteLine($message)'
				'	$exitCode = 1'
				'} finally {'
				'	if ([Environment]::UserInteractive) { try { if (-not [Console]::IsInputRedirected) { [void](Read-Host "Press Enter to close") } } catch {} }'
				'}'
				'if ($exitCode -ne 0) { exit $exitCode }'
			)
			$runnerContent = ($runnerLines -join "`r`n") + "`r`n"
			[IO.File]::WriteAllText($runnerPath, $runnerContent, [Text.UTF8Encoding]::new($true))

			$psExe = [string]$Paths.PowerShellExe
			if ($runnerPath -match '["%\r\n\x00]' -or $psExe -match '["%\r\n\x00]') {
				throw "unsafe characters in RunOnce command"
			}
			$cmd = '"' + $psExe + '" -NoProfile -ExecutionPolicy RemoteSigned -File "' + $runnerPath + '" ' + $stateSha
			if ($cmd.Length -gt 512) {
				throw "RunOnce command exceeds maximum length"
			}

			Clear-WslPriorRunOnceValues
			Set-WslRunOnceValue -Name $runOnceName -Value $cmd
			$readBack = Get-WslRunOnceValue -Name $runOnceName
			if ($readBack -cne $cmd) {
				throw "RunOnce readback mismatch"
			}

			return $receipt
		} catch {
			Remove-WslResume -Receipt $receipt
			return $null
		}
	}

	function Read-WslResume([string]$Directory, [string]$ExpectedDigest, $Facts) {
		function ConvertFrom-WslIsoUtc($Value) {
			if ($Value -is [datetime]) {
				if ($Value.Kind -eq [DateTimeKind]::Unspecified) { return $null }
				return $Value.ToUniversalTime()
			}
			if ($Value -is [string] -and $Value -match '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$') {
				$dt = [datetime]::MinValue
				if ([datetime]::TryParseExact($Value, "o", [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind, [ref]$dt)) {
					return $dt.ToUniversalTime()
				}
				if ([datetime]::TryParse($Value, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind, [ref]$dt)) {
					return $dt.ToUniversalTime()
				}
			}
			return $null
		}

		try {
			if ([string]::IsNullOrWhiteSpace($Directory)) {
				return [pscustomobject]@{ Valid = $false; State = $null; Reason = "missing resume directory" }
			}
			$leaf = [IO.Path]::GetFileName($Directory.TrimEnd('\', '/'))
			if ($leaf -cnotmatch '^pcwsl-([0-9a-f]{16})$') {
				return [pscustomobject]@{ Valid = $false; State = $null; Reason = "invalid resume directory name" }
			}
			$dirNonce = $Matches[1]
			if ([string]::IsNullOrWhiteSpace($ExpectedDigest) -or $ExpectedDigest -cnotmatch '^[0-9a-f]{64}$') {
				return [pscustomobject]@{ Valid = $false; State = $null; Reason = "invalid state digest" }
			}
			if (-not (Test-Path -LiteralPath $Directory -PathType Container)) {
				return [pscustomobject]@{ Valid = $false; State = $null; Reason = "resume directory not found" }
			}
			if (([IO.File]::GetAttributes($Directory) -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
				return [pscustomobject]@{ Valid = $false; State = $null; Reason = "resume directory is a reparse point" }
			}

			$statePath = Join-Path $Directory "state.json"
			if (-not (Test-Path -LiteralPath $statePath -PathType Leaf)) {
				return [pscustomobject]@{ Valid = $false; State = $null; Reason = "state file not found" }
			}
			if (([IO.File]::GetAttributes($statePath) -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
				return [pscustomobject]@{ Valid = $false; State = $null; Reason = "state file is a reparse point" }
			}
			$info = [IO.FileInfo]::new($statePath)
			if ($info.Length -le 0 -or $info.Length -gt 4096) {
				return [pscustomobject]@{ Valid = $false; State = $null; Reason = "state file size out of bounds" }
			}

			[byte[]]$rawBytes = [IO.File]::ReadAllBytes($statePath)
			if ($rawBytes.Length -le 0 -or $rawBytes.Length -gt 4096) {
				return [pscustomobject]@{ Valid = $false; State = $null; Reason = "state content size out of bounds" }
			}
			$actualDigest = Get-WslBytesSha256 -Bytes $rawBytes
			if ($actualDigest -cne $ExpectedDigest) {
				return [pscustomobject]@{ Valid = $false; State = $null; Reason = "state digest mismatch" }
			}

			$jsonText = [Text.UTF8Encoding]::new($false, $true).GetString($rawBytes)
			$obj = $jsonText | ConvertFrom-Json
			if ($null -eq $obj) {
				return [pscustomobject]@{ Valid = $false; State = $null; Reason = "empty state object" }
			}

			$expectedKeys = @("schema", "nonce", "sid", "createdUtc", "bootUtc", "distro", "version", "channel", "sdk", "modifyPath", "auto", "post", "gui", "force")
			$actualKeys = @($obj.PSObject.Properties | ForEach-Object { $_.Name })
			if ($actualKeys.Count -ne $expectedKeys.Count) {
				return [pscustomobject]@{ Valid = $false; State = $null; Reason = "unexpected state schema keys" }
			}
			foreach ($k in $expectedKeys) {
				if ($actualKeys -cnotcontains $k) {
					return [pscustomobject]@{ Valid = $false; State = $null; Reason = "missing state key $k" }
				}
			}

			if ((-not ($obj.schema -is [int] -or $obj.schema -is [long])) -or ([int]$obj.schema -ne 1)) {
				return [pscustomobject]@{ Valid = $false; State = $null; Reason = "unsupported state schema" }
			}
			if (($obj.nonce -isnot [string]) -or ($obj.nonce -cne $dirNonce)) {
				return [pscustomobject]@{ Valid = $false; State = $null; Reason = "nonce mismatch" }
			}
			if ($null -eq $Facts -or [string]::IsNullOrWhiteSpace($Facts.CurrentSid) -or ($obj.sid -isnot [string]) -or ($obj.sid -cne [string]$Facts.CurrentSid)) {
				return [pscustomobject]@{ Valid = $false; State = $null; Reason = "account SID mismatch" }
			}

			$createdDt = ConvertFrom-WslIsoUtc $obj.createdUtc
			if ($null -eq $createdDt) {
				return [pscustomobject]@{ Valid = $false; State = $null; Reason = "invalid createdUtc timestamp" }
			}
			$age = (Get-Date).ToUniversalTime() - $createdDt
			if ($age.TotalMinutes -lt -5 -or $age.TotalHours -gt 48) {
				return [pscustomobject]@{ Valid = $false; State = $null; Reason = "resume state expired" }
			}

			$recordedBoot = ConvertFrom-WslIsoUtc $obj.bootUtc
			if ($null -eq $recordedBoot -or $Facts.LastBootUpTimeUtc -isnot [datetime]) {
				return [pscustomobject]@{ Valid = $false; State = $null; Reason = "invalid bootUtc timestamp" }
			}
			if ([Math]::Abs(($Facts.LastBootUpTimeUtc.ToUniversalTime() - $recordedBoot).TotalSeconds) -le 5) {
				return [pscustomobject]@{ Valid = $false; State = $null; Reason = "system has not restarted since staging" }
			}

			if (($obj.distro -isnot [string]) -or ($obj.distro -cnotin @("Ubuntu", "Debian"))) {
				return [pscustomobject]@{ Valid = $false; State = $null; Reason = "invalid target distribution" }
			}
			if (($obj.version -isnot [string]) -or (($obj.version -cne "latest") -and ($obj.version -cnotmatch '^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$'))) {
				return [pscustomobject]@{ Valid = $false; State = $null; Reason = "invalid version specification" }
			}
			if (($obj.channel -isnot [string]) -or ($obj.channel -cne "latest")) {
				return [pscustomobject]@{ Valid = $false; State = $null; Reason = "invalid channel" }
			}
			if (($obj.sdk -isnot [bool]) -or ($obj.modifyPath -isnot [bool]) -or ($obj.post -isnot [bool]) -or ($obj.force -isnot [bool])) {
				return [pscustomobject]@{ Valid = $false; State = $null; Reason = "invalid boolean option in state" }
			}
			if (($obj.auto -isnot [string]) -or ($obj.auto -cnotin @("0", "1", "preserve"))) {
				return [pscustomobject]@{ Valid = $false; State = $null; Reason = "invalid auto-update option" }
			}
			if (($obj.gui -isnot [string]) -or ($obj.gui -cnotin @("0", "1", "ask"))) {
				return [pscustomobject]@{ Valid = $false; State = $null; Reason = "invalid desktop option" }
			}

			return [pscustomobject]@{ Valid = $true; State = $obj; Reason = "" }
		} catch {
			return [pscustomobject]@{ Valid = $false; State = $null; Reason = ([string]$_.Exception.Message) }
		}
	}

	function Test-WslStatusReady($Paths) {
		if ($null -eq $Paths -or -not $Paths.WslExists) { return $false }
		try {
			$res = Invoke-WslProcess -FilePath $Paths.WslExe -ArgumentList @("--status") -TimeoutMs 15000
			return (-not $res.TimedOut -and $res.ExitCode -eq 0)
		} catch {
			return $false
		}
	}

	function Enable-WslPlatform($Facts, $Paths, $ResumeReceipt) {
		$hasNoDistro = $false
		if ($Paths.WslExists) {
			try {
				$helpRes = Invoke-WslProcess -FilePath $Paths.WslExe -ArgumentList @("--help") -TimeoutMs 10000
				if (-not $helpRes.TimedOut) {
					$helpText = (ConvertFrom-WslBytes $helpRes.StdOutBytes) + "`n" + (ConvertFrom-WslBytes $helpRes.StdErrBytes)
					if ($helpText -match '--no-distribution') { $hasNoDistro = $true }
				}
			} catch {}
		}

		$exe = ""
		$argv = @()
		if ($Paths.WslExists -and $hasNoDistro) {
			$exe = $Paths.WslExe
			$argv = @("--install", "--no-distribution")
		} elseif ($Paths.DismExists) {
			$exe = $Paths.DismExe
			$argList = New-Object System.Collections.Generic.List[string]
			[void]$argList.Add("/Online")
			[void]$argList.Add("/Enable-Feature")
			if ($Facts.VmPlatformState -ne 1) { [void]$argList.Add("/FeatureName:VirtualMachinePlatform") }
			if ($Facts.WslFeatureState -ne 1) { [void]$argList.Add("/FeatureName:Microsoft-Windows-Subsystem-Linux") }
			if ($argList.Count -eq 2) { [void]$argList.Add("/FeatureName:VirtualMachinePlatform") }
			[void]$argList.Add("/All")
			[void]$argList.Add("/NoRestart")
			$argv = [string[]]$argList.ToArray()
		} else {
			Remove-WslResume -Receipt $ResumeReceipt
			WarnOptional "Required Windows feature tools were not found; continuing with Plain Windows install."
			return "Native"
		}

		$elev = Start-WslElevatedFeature -FilePath $exe -ArgumentList $argv
		if ($elev.Cancelled) {
			Remove-WslResume -Receipt $ResumeReceipt
			WarnOptional "Administrator approval was declined; continuing with Plain Windows install."
			return "Native"
		}
		if ($elev.ExitCode -eq 3010) {
			Ok "Windows WSL 2 features were enabled; a restart is required to finish setup."
			Say "Restart Windows to finish enabling WSL 2. PanCode Linux setup will continue automatically after you sign back in."
			Say "To install on Plain Windows instead, run: & ([scriptblock]::Create((irm https://pancode.dev/install.ps1))) -PlainWindows"
			return "PendingReboot"
		}
		if ($elev.ExitCode -eq 0) {
			$postFacts = Get-WslHostFacts
			if ($null -ne $postFacts -and $postFacts.VmPlatformState -eq 1 -and (Test-WslStatusReady $Paths)) {
				Remove-WslResume -Receipt $ResumeReceipt
				return "Ready"
			}
			Ok "Windows WSL 2 features were enabled; a restart is required to activate WSL 2."
			Say "Restart Windows to finish enabling WSL 2. PanCode Linux setup will continue automatically after you sign back in."
			Say "To install on Plain Windows instead, run: & ([scriptblock]::Create((irm https://pancode.dev/install.ps1))) -PlainWindows"
			return "PendingReboot"
		}

		Remove-WslResume -Receipt $ResumeReceipt
		WarnOptional "Enabling Windows WSL features failed (exit $($elev.ExitCode)); continuing with Plain Windows install."
		return "Native"
	}

	function Install-WslDistribution($Paths, $Facts, [string]$TargetDistro) {
		if ($TargetDistro -cnotin @("Ubuntu", "Debian")) { return $null }
		if ($null -eq $Paths -or -not $Paths.WslExists) { return $null }
		Say "Windows will install $TargetDistro without administrator rights and prompt for a new Linux username and password."
		Say "If a Linux shell opens after creating your user, type 'exit' so PanCode setup continues."
		try {
			$installRes = Invoke-WslProcess -FilePath $Paths.WslExe -ArgumentList @("--install", "-d", $TargetDistro) -Interactive
			if ($null -eq $installRes) { return $null }
		} catch {
			return $null
		}
		$postFacts = Get-WslHostFacts
		$inv = Get-WslInventory -Paths $Paths -Facts $postFacts
		if ($inv.Status -ne "ok" -or @($inv.EligibleV2).Count -eq 0) { return $null }
		$elig = @($inv.EligibleV2)
		foreach ($d in $elig) {
			if ([string]$d.Name -ieq $TargetDistro) { return [string]$d.Name }
		}
		if ($elig.Count -eq 1 -and ([string]$elig[0].Name).StartsWith($TargetDistro + "-", [StringComparison]::OrdinalIgnoreCase)) {
			return [string]$elig[0].Name
		}
		return $null
	}

	function Test-WslEnvironment($Paths, [string]$Distro) {
		$probeCmd = @(
			'printf "uid=%s\n" "$(id -u 2>/dev/null || echo 0)"'
			'printf "home=%s\n" "${HOME:-}"'
			'if [ -n "${HOME:-}" ] && [ -d "$HOME" ] && [ -w "$HOME" ]; then echo home_w=1; else echo home_w=0; fi'
			'printf "os=%s\n" "$(uname -s 2>/dev/null || true)"'
			'printf "arch=%s\n" "$(uname -m 2>/dev/null || true)"'
			'gv=$(getconf GNU_LIBC_VERSION 2>/dev/null | awk ''{print $2}'' || true); if [ -z "$gv" ]; then gv=$(ldd --version 2>&1 | head -n 1 | awk ''{for(i=1;i<=NF;i++) if($i ~ /^[0-9]+\.[0-9]+$/) v=$i} END{print v}'' || true); fi; if printf "%s\n" "$gv" | awk -F. ''($1+0 > 2) || ($1+0 == 2 && $2+0 >= 28) {ok=1} END{exit !ok}''; then echo glibc_ok=1; else echo glibc_ok=0; fi'
			'if grep -qiE "microsoft-standard-WSL2|WSL2" /proc/version 2>/dev/null || uname -r 2>/dev/null | grep -qi "WSL2"; then echo wsl2=1; else echo wsl2=0; fi'
			'if command -v bash >/dev/null 2>&1; then echo bash=1; else echo bash=0; fi'
			'if command -v tar >/dev/null 2>&1; then echo tar=1; else echo tar=0; fi'
			'if command -v gzip >/dev/null 2>&1; then echo gzip=1; else echo gzip=0; fi'
			'if command -v sha256sum >/dev/null 2>&1 || command -v shasum >/dev/null 2>&1 || command -v openssl >/dev/null 2>&1; then echo sha=1; else echo sha=0; fi'
			'if command -v curl >/dev/null 2>&1 || command -v wget >/dev/null 2>&1; then echo dl=1; else echo dl=0; fi'
			'if command -v bwrap >/dev/null 2>&1; then echo bwrap=1; else echo bwrap=0; fi'
			'if command -v apt-get >/dev/null 2>&1; then echo apt=1; else echo apt=0; fi'
			'if command -v sudo >/dev/null 2>&1; then echo sudo=1; else echo sudo=0; fi'
		) -join '; '

		function Invoke-WslEnvProbe {
			try {
				$probeBytes = [Text.UTF8Encoding]::new($false).GetBytes($probeCmd + "`n")
				$res = Invoke-WslProcess -FilePath $Paths.WslExe -ArgumentList @("-d", $Distro, "--exec", "/bin/sh", "-s") -InputBytes $probeBytes -TimeoutMs 15000
				if ($res.TimedOut -or $res.ExitCode -ne 0) { return $null }
				$text = ConvertFrom-WslBytes $res.StdOutBytes
				$m = @{}
				foreach ($line in ($text -split "`n")) {
					if ($line -match '^([a-z0-9_]+)=(.*)$') {
						$m[$Matches[1]] = $Matches[2].Trim()
					}
				}
				return $m
			} catch {
				return $null
			}
		}

		function Test-WslEnvCoreValid($Map) {
			if ($null -eq $Map) { return "Linux probe failed" }
			if (-not $Map.ContainsKey("uid") -or $Map["uid"] -notmatch '^\d+$' -or [int]$Map["uid"] -eq 0) { return "default Linux user is root" }
			if (-not $Map.ContainsKey("home") -or -not ([string]$Map["home"]).StartsWith("/") -or $Map["home"] -eq "/root" -or $Map["home_w"] -ne "1") { return "Linux home directory is not writable" }
			if ($Map["os"] -ne "Linux") { return "unexpected Linux OS" }
			if ($Map["arch"] -ne "x86_64") { return "unsupported Linux architecture" }
			if ($Map["glibc_ok"] -ne "1") { return "glibc 2.28 or newer is required" }
			if ($Map["wsl2"] -ne "1") { return "distribution is not running on WSL 2" }
			return ""
		}

		$map = Invoke-WslEnvProbe
		$coreErr = Test-WslEnvCoreValid $map
		if ($coreErr) {
			return [pscustomobject]@{ Ready = $false; HasBwrap = $false; Reason = $coreErr }
		}

		$allowlist = @("bash", "tar", "gzip", "curl", "ca-certificates", "bubblewrap")
		$missingList = New-Object System.Collections.Generic.List[string]
		if ($map["bash"] -ne "1") { [void]$missingList.Add("bash") }
		if ($map["tar"] -ne "1") { [void]$missingList.Add("tar") }
		if ($map["gzip"] -ne "1") { [void]$missingList.Add("gzip") }
		if ($map["dl"] -ne "1") {
			[void]$missingList.Add("curl")
			[void]$missingList.Add("ca-certificates")
		}
		if ($map["bwrap"] -ne "1") { [void]$missingList.Add("bubblewrap") }

		$pkgs = @($missingList.ToArray() | Where-Object { $allowlist -contains $_ } | Select-Object -Unique)
		if ($pkgs.Count -gt 0 -and $map["apt"] -eq "1" -and $map["sudo"] -eq "1") {
			Say ("Missing Linux packages in " + $Distro + ": " + ($pkgs -join ", "))
			$ans = Read-WslPrompt ("Install missing Linux packages now using sudo apt-get in $Distro? [y/N]")
			if ($null -ne $ans -and ($ans.Trim() -match '^(?i)y(?:es)?$')) {
				$aptCmd = "sudo apt-get update && sudo apt-get install -y " + ($pkgs -join " ")
				try {
					$aptRes = Invoke-WslProcess -FilePath $Paths.WslExe -ArgumentList @("-d", $Distro, "--exec", "/bin/sh", "-c", $aptCmd) -Interactive
					[void]$aptRes
				} catch {}
				$map = Invoke-WslEnvProbe
				$coreErr = Test-WslEnvCoreValid $map
				if ($coreErr) {
					return [pscustomobject]@{ Ready = $false; HasBwrap = $false; Reason = $coreErr }
				}
			}
		}

		if ($map["bash"] -ne "1" -or $map["tar"] -ne "1" -or $map["gzip"] -ne "1" -or $map["dl"] -ne "1" -or $map["sha"] -ne "1") {
			return [pscustomobject]@{ Ready = $false; HasBwrap = $false; Reason = "missing required Linux tools" }
		}

		if ($map["bwrap"] -ne "1") {
			Say "PanCode's OS sandbox in Linux needs bubblewrap (bwrap), which is not installed in $Distro."
			$bAns = Read-WslPrompt ("Continue installing PanCode in Linux ($Distro) without bubblewrap for now? [y/N]")
			if ($null -eq $bAns -or ($bAns.Trim() -notmatch '^(?i)y(?:es)?$')) {
				return [pscustomobject]@{ Ready = $false; HasBwrap = $false; Reason = "bubblewrap not installed" }
			}
		}

		return [pscustomobject]@{ Ready = $true; HasBwrap = ($map["bwrap"] -eq "1"); Reason = "" }
	}

	function Get-VerifiedLinuxInstaller([string]$VersionSpec, [string]$ReleaseBaseUrl, [string]$ChannelBaseUrl) {
		$workDir = Join-Path ([IO.Path]::GetTempPath()) ("pancode-wsl-dl-" + (New-WslResumeNonce).Substring(0, 8))
		[void][IO.Directory]::CreateDirectory($workDir)
		try {
			$resolved = $VersionSpec
			if ($resolved -eq "latest") {
				[byte[]]$latestBytes = Get-WslUrlBytes -Url ($ChannelBaseUrl.TrimEnd("/") + "/latest") -WorkDir $workDir -FileName "latest"
				$latestText = [Text.UTF8Encoding]::new($false).GetString($latestBytes)
				if ($latestText.Length -gt 0 -and $latestText[0] -eq [char]0xFEFF) { $latestText = $latestText.Substring(1) }
				$firstLine = ($latestText -split "`r?`n" | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -First 1)
				$resolved = if ($null -ne $firstLine) { $firstLine.Trim() } else { "" }
			}
			if ([string]::IsNullOrWhiteSpace($resolved) -or $resolved -cnotmatch '^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$') {
				throw "invalid resolved version '$resolved'"
			}

			$relBase = $ReleaseBaseUrl.TrimEnd("/")
			[byte[]]$sumsBytes = Get-WslUrlBytes -Url ("$relBase/v$resolved/SHA256SUMS") -WorkDir $workDir -FileName "SHA256SUMS"
			[byte[]]$shBytes = Get-WslUrlBytes -Url ("$relBase/v$resolved/install.sh") -WorkDir $workDir -FileName "install.sh"

			$sumsText = [Text.UTF8Encoding]::new($false).GetString($sumsBytes)
			if ($sumsText.Length -gt 0 -and $sumsText[0] -eq [char]0xFEFF) { $sumsText = $sumsText.Substring(1) }
			$matchedHashes = New-Object System.Collections.Generic.List[string]
			foreach ($rawLine in ($sumsText -split "`n")) {
				$line = $rawLine.TrimEnd("`r")
				if ($line -match '^([0-9a-fA-F]{64})\s+\*?install\.sh$') {
					[void]$matchedHashes.Add($Matches[1].ToLowerInvariant())
				}
			}
			if ($matchedHashes.Count -ne 1) {
				throw "SHA256SUMS did not contain a unique entry for install.sh"
			}
			$expectedSha = $matchedHashes[0]
			$actualSha = Get-WslBytesSha256 -Bytes $shBytes
			if ($actualSha -cne $expectedSha) {
				throw "install.sh SHA-256 verification failed"
			}

			return [pscustomobject]@{
				Version = $resolved
				ScriptBytes = $shBytes
				Sha256 = $actualSha
			}
		} finally {
			Remove-Item -LiteralPath $workDir -Recurse -Force -ErrorAction SilentlyContinue
		}
	}

	function Invoke-WslInstall($Paths, [string]$Distro, [byte[]]$ShBytes, $PlanOptions, [string]$Mirror) {
		$argv = New-Object System.Collections.Generic.List[string]
		[void]$argv.Add("-d")
		[void]$argv.Add($Distro)
		[void]$argv.Add("--exec")
		[void]$argv.Add("/usr/bin/env")

		if (-not [string]::IsNullOrWhiteSpace($Mirror)) {
			if ($Mirror -match '[\x00-\x1F\x7F"''\s]' -or $Mirror -notmatch '^(?i)(https?|file)://') {
				WarnOptional "Unsupported release mirror URL for Linux setup; continuing with Plain Windows install."
				return "Native"
			}
			$linuxMirror = $Mirror
			if ($Mirror.StartsWith("file://", [StringComparison]::OrdinalIgnoreCase)) {
				$localPath = ([uri]$Mirror).LocalPath
				$wpRes = Invoke-WslProcess -FilePath $Paths.WslExe -ArgumentList @("-d", $Distro, "--exec", "wslpath", "-u", $localPath) -TimeoutMs 10000
				if ($wpRes.TimedOut -or $wpRes.ExitCode -ne 0) {
					WarnOptional "Could not map local release mirror path into Linux ($Distro); continuing with Plain Windows install."
					return "Native"
				}
				$wslPath = (ConvertFrom-WslBytes $wpRes.StdOutBytes).Trim()
				if (-not $wslPath.StartsWith("/") -or $wslPath -match '[\x00-\x1F\x7F]') {
					WarnOptional "Invalid mapped release mirror path in Linux ($Distro); continuing with Plain Windows install."
					return "Native"
				}
				$linuxMirror = "file://" + $wslPath
			}
			[void]$argv.Add("PANCODE_RELEASE_MIRROR=" + $linuxMirror)
		}

		[void]$argv.Add("/bin/sh")
		[void]$argv.Add("-s")
		[void]$argv.Add("--")
		[void]$argv.Add("--yes")
		[void]$argv.Add("--channel")
		[void]$argv.Add("latest")
		if (-not [string]::IsNullOrWhiteSpace($PlanOptions.VersionSpec) -and $PlanOptions.VersionSpec -ne "latest") {
			[void]$argv.Add("--version")
			[void]$argv.Add([string]$PlanOptions.VersionSpec)
		}
		if ($PlanOptions.IncludeClaudeSdk) { [void]$argv.Add("--include-claude-sdk") }
		if ($PlanOptions.ModifyPath) { [void]$argv.Add("--modify-path") } else { [void]$argv.Add("--no-modify-path") }
		if ($PlanOptions.Auto -eq "1") { [void]$argv.Add("--auto-update") } elseif ($PlanOptions.Auto -eq "0") { [void]$argv.Add("--no-auto-update") }
		if (-not $PlanOptions.Post) { [void]$argv.Add("--no-post-install") }
		if ($PlanOptions.Gui -ne "0") { [void]$argv.Add("--gui") } else { [void]$argv.Add("--no-gui") }
		if ($PlanOptions.Force) { [void]$argv.Add("--force") }

		$res = Invoke-WslProcess -FilePath $Paths.WslExe -ArgumentList ([string[]]$argv.ToArray()) -InputBytes $ShBytes -TimeoutMs 600000
		$stdoutText = ConvertFrom-WslBytes $res.StdOutBytes
		$stderrText = ConvertFrom-WslBytes $res.StdErrBytes
		if (-not [string]::IsNullOrEmpty($stdoutText)) {
			Write-Host ($stdoutText.TrimEnd("`n"))
		}
		if (-not [string]::IsNullOrEmpty($stderrText)) {
			[Console]::Error.WriteLine($stderrText.TrimEnd("`n"))
		}

		if ($res.TimedOut -or $res.ExitCode -ne 0) {
			WarnOptional "Installing PanCode inside Linux ($Distro) did not complete (exit $($res.ExitCode)); any partial Linux files remain inside $Distro. Continuing with Plain Windows install."
			return "Native"
		}

		$sandboxSummary = "OS sandbox status could not be confirmed; run '~/.local/bin/pancode version --sandbox' inside $Distro to check."
		try {
			$sbBytes = [Text.UTF8Encoding]::new($false).GetBytes('HOME_BIN="${HOME}/.local/bin/pancode"; if [ -x "$HOME_BIN" ]; then "$HOME_BIN" version --sandbox 2>/dev/null; fi' + "`n")
			$sbRes = Invoke-WslProcess -FilePath $Paths.WslExe -ArgumentList @("-d", $Distro, "--exec", "/bin/sh", "-s") -InputBytes $sbBytes -TimeoutMs 10000
			if (-not $sbRes.TimedOut -and $sbRes.ExitCode -eq 0) {
				$sbText = (ConvertFrom-WslBytes $sbRes.StdOutBytes).Trim()
				if (-not [string]::IsNullOrWhiteSpace($sbText)) {
					if ($sbText -match '(?i)(bwrap|bubblewrap)' -and $sbText -notmatch '(?i)(unavailable|disabled|none|missing)') {
						$sandboxSummary = "OS sandbox is active inside Linux ($Distro)."
					} elseif ($sbText -match '(?i)(unavailable|disabled|none|missing)') {
						$sandboxSummary = "OS sandbox is not active inside Linux ($Distro); install bubblewrap in Linux to enable it."
					} else {
						$sandboxSummary = "OS sandbox check in Linux ($Distro): " + (($sbText -split "`n")[0].Trim())
					}
				}
			}
		} catch {}

		Ok "PanCode is installed in Linux (WSL 2: $Distro)"
		Say "Run: wsl.exe -d $Distro, then ~/.local/bin/pancode"
		if ($PlanOptions.Gui -ne "0" -and ($stdoutText -match '(?i)Start Menu')) {
			Say "Desktop shortcut: Start Menu (PanCode)"
		}
		Say $sandboxSummary
		return "Installed"
	}

	function Invoke-WslSetup($Options, $Resume) {
		$wslAuto = if ($Options.NoAutoUpdate -or $env:PANCODE_AUTO_UPDATE -eq "0") { "0" } elseif ($env:PANCODE_AUTO_UPDATE -eq "1") { "1" } else { "preserve" }
		if ($Options.AutoUpdate) { $wslAuto = "1" }
		$planOpts = [pscustomobject]@{
			VersionSpec = [string]$spec
			IncludeClaudeSdk = [bool]$Options.IncludeClaudeSdk
			ModifyPath = [bool]$modifyPath
			Auto = [string]$wslAuto
			Post = (-not [bool]$Options.NoPostInstall)
			Gui = [string]$installGui
			Force = [bool]$Options.Force
		}

		if ($null -ne $Resume) {
			$resumeDir = if ($null -ne $Resume.Directory) { [string]$Resume.Directory } else { "" }
			$resumeDigest = if ($null -ne $Resume.Digest) { [string]$Resume.Digest } else { "" }
			$dirLeaf = if (-not [string]::IsNullOrWhiteSpace($resumeDir)) { [IO.Path]::GetFileName($resumeDir.TrimEnd('\', '/')) } else { "" }
			$runOnceName = if ($dirLeaf -cmatch '^pcwsl-([0-9a-f]{16})$') { "PanCode.WSL." + $Matches[1] } else { "" }
			if ($runOnceName) { Remove-WslRunOnceValue -Name $runOnceName }
			$cleanupReceipt = [pscustomobject]@{
				RunOnceName = $runOnceName
				Directory = $resumeDir
				RunnerPath = if (-not [string]::IsNullOrWhiteSpace($resumeDir)) { Join-Path $resumeDir "r.ps1" } else { "" }
				StatePath = if (-not [string]::IsNullOrWhiteSpace($resumeDir)) { Join-Path $resumeDir "state.json" } else { "" }
			}
			try {
				if ($manifestFile -and (Test-Path -LiteralPath $manifestFile)) {
					WarnOptional "PanCode is already installed on Windows; leaving the existing installation unchanged."
					return "Installed"
				}
				$paths = Get-WslSystemPaths
				$facts = Get-WslHostFacts
				$readRes = Read-WslResume -Directory $resumeDir -ExpectedDigest $resumeDigest -Facts $facts
				if (-not $readRes.Valid) {
					WarnOptional ("Could not resume Linux (WSL 2) setup (" + $readRes.Reason + "); continuing with Plain Windows install using safe defaults.")
					return "Native"
				}
				$state = $readRes.State
				$planOpts.VersionSpec = [string]$state.version
				$planOpts.IncludeClaudeSdk = [bool]$state.sdk
				$planOpts.ModifyPath = [bool]$state.modifyPath
				$planOpts.Auto = [string]$state.auto
				$planOpts.Post = [bool]$state.post
				$planOpts.Gui = [string]$state.gui
				$planOpts.Force = [bool]$state.force
				$Options.Version = if ($planOpts.VersionSpec -ne "latest") { $planOpts.VersionSpec } else { "" }
				$Options.IncludeClaudeSdk = $planOpts.IncludeClaudeSdk
				$Options.ModifyPath = $planOpts.ModifyPath
				$Options.NoModifyPath = (-not $planOpts.ModifyPath)
				$Options.AutoUpdate = ($planOpts.Auto -eq "1")
				$Options.NoAutoUpdate = ($planOpts.Auto -eq "0")
				$Options.NoPostInstall = (-not $planOpts.Post)
				$Options.Gui = ($planOpts.Gui -eq "1")
				$Options.NoGui = ($planOpts.Gui -eq "0")
				$Options.Force = $planOpts.Force
				Set-Variable -Scope 1 -Name spec -Value $planOpts.VersionSpec
				Set-Variable -Scope 1 -Name installGui -Value $planOpts.Gui
				Set-Variable -Scope 1 -Name modifyPath -Value $planOpts.ModifyPath
				Set-Variable -Scope 1 -Name bundleSource -Value "PanCode $($planOpts.VersionSpec) for $build from $ReleaseBase"

				if ($facts.IsAdmin -or $facts.WslPolicyBlocked -or $facts.PartOfDomain -or $facts.MdmEnrolled -or $facts.PolicyReadDenied) {
					WarnOptional "System policy or session state does not allow automated Linux (WSL 2) setup; continuing with Plain Windows install."
					return "Native"
				}

				$statusReady = Test-WslStatusReady -Paths $paths
				$inv = Get-WslInventory -Paths $paths -Facts $facts
				$targetDistro = $null
				if ($inv.Status -eq "ok" -and @($inv.EligibleV2).Count -gt 0) {
					$elig = @($inv.EligibleV2)
					$targetDistro = [string]$elig[0].Name
					foreach ($d in $elig) {
						if ([string]$d.Name -ieq [string]$state.distro) { $targetDistro = [string]$d.Name; break }
					}
				} elseif ($inv.Status -eq "empty" -and -not $inv.HasAnyRegistration -and $statusReady -and $facts.VmPlatformState -eq 1 -and $paths.WslExists) {
					$targetDistro = Install-WslDistribution -Paths $paths -Facts $facts -TargetDistro ([string]$state.distro)
					if ([string]::IsNullOrWhiteSpace($targetDistro)) {
						WarnOptional "Could not finish setting up $($state.distro) in WSL 2; continuing with Plain Windows install."
						return "Native"
					}
				} else {
					WarnOptional "WSL 2 is not ready after restart; continuing with Plain Windows install."
					return "Native"
				}

				$envRes = Test-WslEnvironment -Paths $paths -Distro $targetDistro
				if (-not $envRes.Ready) {
					WarnOptional ("Linux environment in " + $targetDistro + " is not ready (" + $envRes.Reason + "); continuing with Plain Windows install.")
					return "Native"
				}

				$verified = $null
				try {
					$verified = Get-VerifiedLinuxInstaller -VersionSpec $planOpts.VersionSpec -ReleaseBaseUrl $ReleaseBase -ChannelBaseUrl $ChannelBase
				} catch {
					WarnOptional ("Could not download or verify Linux installer (" + $_.Exception.Message + "); continuing with Plain Windows install.")
					return "Native"
				}
				return (Invoke-WslInstall -Paths $paths -Distro $targetDistro -ShBytes $verified.ScriptBytes -PlanOptions $planOpts -Mirror $mirror)
			} finally {
				Remove-WslResume -Receipt $cleanupReceipt
			}
		}

		if (-not (Test-WslOfferEligible -Options $Options -InstallRoot $installRoot -BinDir $binDir -ManifestFile $manifestFile)) {
			return "Native"
		}
		$paths = Get-WslSystemPaths
		$facts = Get-WslHostFacts
		if ($facts.IsAdmin) {
			WarnOptional "Running from an elevated PowerShell installs into this account's profile; restart in normal PowerShell for Linux (WSL 2) setup. Continuing with Plain Windows install."
			return "Native"
		}

		$inv = Get-WslInventory -Paths $paths -Facts $facts
		$statusReady = Test-WslStatusReady -Paths $paths
		$cap = Resolve-WslCapabilityPlan -Facts $facts -Inventory $inv -Paths $paths -Mirror $mirror -WslStatusReady $statusReady
		if ($cap.Mode -eq "native-only") {
			if ($cap.Reason -eq "existing-non-v2") {
				Say "Existing WSL distribution(s) were left unchanged (no eligible WSL 2 Linux found); continuing with Plain Windows install."
			} elseif ($cap.Reason -in @("policy-blocked", "managed-or-policy")) {
				Say "This PC's policy does not allow automated WSL 2 setup; continuing with Plain Windows install."
			}
			return "Native"
		}

		$sel = Select-WslUserChoice -CapabilityPlan $cap
		if ($sel.Target -ne "Wsl") { return "Native" }
		if (-not (Confirm-WslPreChangeDisclosure -Selection $sel)) {
			Say "Continuing with Plain Windows install."
			return "Native"
		}

		$targetDistro = $null
		if ($sel.Action -eq "enable-and-provision") {
			$receipt = Stage-WslResume -PlanOptions $planOpts -TargetDistro ([string]$sel.Distro) -Facts $facts -Paths $paths
			if ($null -eq $receipt) {
				WarnOptional "Could not register automatic post-restart resume; continuing with Plain Windows install."
				return "Native"
			}
			$en = Enable-WslPlatform -Facts $facts -Paths $paths -ResumeReceipt $receipt
			if ($en -eq "PendingReboot") { return "PendingReboot" }
			if ($en -ne "Ready") { return "Native" }

			$postFacts = Get-WslHostFacts
			$postInv = Get-WslInventory -Paths $paths -Facts $postFacts
			if ($postInv.Status -eq "ok" -and @($postInv.EligibleV2).Count -gt 0) {
				$targetDistro = [string]@($postInv.EligibleV2)[0].Name
			} elseif ($postInv.Status -eq "empty" -and -not $postInv.HasAnyRegistration) {
				$targetDistro = Install-WslDistribution -Paths $paths -Facts $postFacts -TargetDistro ([string]$sel.Distro)
			} else {
				WarnOptional "Existing or uncertain WSL state was found after enabling features; continuing with Plain Windows install."
				return "Native"
			}
			if ([string]::IsNullOrWhiteSpace($targetDistro)) {
				WarnOptional "Could not finish setting up $($sel.Distro) in WSL 2; continuing with Plain Windows install."
				return "Native"
			}
		} elseif ($sel.Action -eq "provision-distro") {
			$reFacts = Get-WslHostFacts
			$reInv = Get-WslInventory -Paths $paths -Facts $reFacts
			if ($reInv.Status -ne "empty" -or $reInv.HasAnyRegistration) {
				WarnOptional "Existing or uncertain WSL state was found; continuing with Plain Windows install."
				return "Native"
			}
			$targetDistro = Install-WslDistribution -Paths $paths -Facts $reFacts -TargetDistro ([string]$sel.Distro)
			if ([string]::IsNullOrWhiteSpace($targetDistro)) {
				WarnOptional "Could not finish setting up $($sel.Distro) in WSL 2; continuing with Plain Windows install."
				return "Native"
			}
		} else {
			$targetDistro = [string]$sel.Distro
		}

		$envRes = Test-WslEnvironment -Paths $paths -Distro $targetDistro
		if (-not $envRes.Ready) {
			WarnOptional ("Linux environment in " + $targetDistro + " is not ready (" + $envRes.Reason + "); continuing with Plain Windows install.")
			return "Native"
		}

		$verified = $null
		try {
			$verified = Get-VerifiedLinuxInstaller -VersionSpec $planOpts.VersionSpec -ReleaseBaseUrl $ReleaseBase -ChannelBaseUrl $ChannelBase
		} catch {
			WarnOptional ("Could not download or verify Linux installer (" + $_.Exception.Message + "); continuing with Plain Windows install.")
			return "Native"
		}
		return (Invoke-WslInstall -Paths $paths -Distro $targetDistro -ShBytes $verified.ScriptBytes -PlanOptions $planOpts -Mirror $mirror)
	}

	$wslOutcome = "Native"
	try {
		$wslOutcome = Invoke-WslSetup -Options $Options -Resume $Resume
	} catch {
		WarnOptional ("Linux (WSL 2) setup could not complete (" + ($_.Exception.Message) + "); continuing with Plain Windows install.")
		$wslOutcome = "Native"
	}
	if ($wslOutcome -eq "Installed" -or $wslOutcome -eq "PendingReboot") { return }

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
		if ($modifyPath) {
			Say "would add $binDir to your user PATH if not already present (use -NoModifyPath or PANCODE_MODIFY_PATH=0 to skip)"
		}
		Ok "dry run complete; nothing was downloaded or changed"
		return
	}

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
	try { New-Item -ItemType Directory -Path $lock -ErrorAction Stop | Out-Null }
	catch {
		$ownerPid = ([string](Get-Content -LiteralPath $lockPid -Raw -ErrorAction SilentlyContinue)).Trim()
		$ownerHost = ([string](Get-Content -LiteralPath $lockHost -Raw -ErrorAction SilentlyContinue)).Trim()
		$parsed = 0
		$reclaimed = $false
		if ($ownerHost -and $ownerHost -eq $thisHost -and [int]::TryParse($ownerPid, [ref]$parsed) -and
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
		if (-not $reclaimed) {
			$who = if ($ownerHost) { $ownerHost } else { "an unrecorded host" }
			# Exit 75 (EX_TEMPFAIL), not 1: a held lock is another run or a recent
			# crash, so a background update retries later instead of recording a failure.
			[Console]::Error.WriteLine("[install] error: installation locked at $lock by pid $ownerPid on $who. If that process has exited, remove only that lock directory and retry.")
			exit 75
		}
	}
	[IO.File]::WriteAllText($lockHost, $thisHost)
	[IO.File]::WriteAllText($lockPid, [string]$PID)
	(Get-Item -LiteralPath $lock).LastWriteTime = Get-Date
	$work = $null
	$launchMode = $null
	$preExistingChildren = @{}
	Get-CimInstance Win32_Process -Filter "ParentProcessId=$PID" -ErrorAction SilentlyContinue |
		ForEach-Object { $preExistingChildren[[int]$_.ProcessId] = $true }
	try {
	if ((Test-Path -LiteralPath $manifestFile) -and [int](Get-Content -LiteralPath $manifestFile -Raw | ConvertFrom-Json).schema -ne 3) {
		Fail "$installRoot holds an installation this installer cannot read. Remove that directory (your settings and sessions live elsewhere and stay), or choose another -InstallDir, then rerun."
	}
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
		$previous = if ($old -and $old.current -and (Test-Path -LiteralPath $old.current)) { $old.current } else { "" }
		if ($Options.Bundle) {
			$bundleFile = $bundleSource
		} else {
			$resolved = $spec
			if ($spec -eq "latest") {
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
			$expected = (Get-Content -LiteralPath $sums | Where-Object { $_ -match "^([0-9a-f]{64})\s+\*?$([regex]::Escape($asset))$" } | Select-Object -First 1) -replace "\s.*$", ""
			if (-not $expected) { Fail "PanCode $resolved ships no $build bundle" }
			$bundleFile = Join-Path $work $asset
			Say "downloading $asset"
			try { Get-File "$ReleaseBase/v$resolved/$asset" $bundleFile } catch { Fail "could not download $ReleaseBase/v$resolved/$asset ($(Get-DownloadFailure $_))" }
			$actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $bundleFile).Hash.ToLowerInvariant()
			if ($actual -ne $expected) { Fail "$asset has SHA-256 $actual, but the release lists $expected; nothing was installed" }
			Ok "verified $asset (sha256 $expected)"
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
		if (-not $Options.Bundle) {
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
				Fail "a PanCode component is missing from the release for $resolved; nothing was installed"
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
				$keptVersion = & (Join-Path $dir "node.exe") -e 'try{const p=require(process.argv[1]);if(p.name!==process.argv[2])process.exit(1);process.stdout.write(p.version)}catch{process.exit(1)}' (Join-Path $dir "lib\node_modules\pancode\package.json") $bundlePackage.name
				if ($LASTEXITCODE -ne 0 -or [string]$keptVersion -ne [string]$bundlePackage.version) { continue }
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
			if ($pkg.name -notin $PackageName, $OldPackageName) { Fail "$bundleFile does not hold the $PackageName package" }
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

		# Unpack verified PanTerm into <data>\tools\panterm\<version>\panterm.exe before post-install and GUI
		# background/Start Menu setup so both find and target PanTerm (I-6 d/e).
		if (-not $pantermReused -and $pantermArchive) {
			$ptScript = Join-Path $work "install-panterm.cjs"
			$ptCode = @'
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const zlib = require("node:zlib");

const [archivePath, destDir, version, asset, archiveSha256, dataRoot] = process.argv.slice(2);
const binName = "panterm.exe";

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
			if (parsed && parsed.schema === 1 && parsed.owner === "pancode" && parsed.id === "panterm") existingReceipt = parsed;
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
			if (typeof prev !== "string" || !prev || nextSet.has(prev) || prev.includes("..") || prev.startsWith("/")) continue;
			try { fs.rmSync(path.join(destDir, ...prev.split("/")), { force: true }); } catch {}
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
const STALE_MS = 3600000;
const now = Date.now();
for (const entry of fs.readdirSync(parent)) {
	if (entry === version) continue;
	const full = path.join(parent, entry);
	let st;
	try { st = fs.lstatSync(full); } catch { continue; }
	if (!st.isDirectory()) continue;
	if (/^\..+\.(?:replaced|incomplete)-/.test(entry)) {
		if (now - st.mtimeMs >= STALE_MS) {
			try { fs.rmSync(full, { recursive: true, force: true }); } catch {}
		}
		continue;
	}
	if (entry.startsWith(".")) continue;
	try {
		const siblingReceipt = JSON.parse(fs.readFileSync(path.join(full, "pancode-install.json"), "utf8"));
		if (siblingReceipt && siblingReceipt.schema === 1 && siblingReceipt.owner === "pancode" && siblingReceipt.id === "panterm") {
			fs.rmSync(full, { recursive: true, force: true });
		}
	} catch {}
}
'@
			$ptRerun = if ($Options.Bundle) { "powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 -Bundle '$bundleSource'" } else { "irm https://pancode.dev/install.ps1 | iex" }
			try {
				[IO.File]::WriteAllText($ptScript, $ptCode, [Text.UTF8Encoding]::new($false))
				$ptResult = Invoke-NativeCapture $node @($ptScript, $pantermArchive, $pantermInstallDir, $pantermVersion, $pantermAsset, $pantermExpectedSha, $pantermDataRoot)
				$installedPantermBin = Join-Path $pantermInstallDir "panterm.exe"
				if ($ptResult.ExitCode -ne 0 -or -not (Test-Path -LiteralPath $installedPantermBin)) {
					Warn "PanCode is installed, but an optional desktop component could not be set up; PanCode will open in your terminal. Rerun the installer to retry: $ptRerun"
				} else {
					$pantermChanged = $true
				}
			} catch {
				Warn "PanCode is installed, but an optional desktop component could not be set up; PanCode will open in your terminal. Rerun the installer to retry: $ptRerun"
			}
		}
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
		$run = if (-not [bool]$InvokedAsFile -and $onCurrentPath) { "pancode" } else { "& '" + $launcher.Replace("'", "''") + "'" }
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
		NoModifyPath = [bool]$NoModifyPath; NoAutoUpdate = [bool]$NoAutoUpdate; AutoUpdate = [bool]$AutoUpdate; Rollback = [bool]$Rollback
		LeavePrerelease = [bool]$LeavePrerelease; NoPostInstall = [bool]$NoPostInstall; Gui = [bool]$Gui; NoGui = [bool]$NoGui
		Yes = [bool]$Yes; Force = [bool]$Force; DryRun = [bool]$DryRun; PlainWindows = [bool]$PlainWindows
	})
} catch {
	# An installer refusal is one line with its fix, as on Linux; anything else keeps its position for a bug report.
	$message = $_.Exception.Message
	if (-not $message.StartsWith("[install] error:")) { $message = "[install] error: $message`n$($_.InvocationInfo.PositionMessage)" }
	[Console]::Error.WriteLine($message)
	# A file run reports failure through its exit code; under `irm | iex`, exit would close the caller's shell.
	if ($InvokedAsFile) { exit 1 }
}
