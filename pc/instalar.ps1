# Instala Spotify por voz (modo PC con palabra clave «Oye Clotilde»).
#   powershell -ExecutionPolicy Bypass -File instalar.ps1 [-ClientId <id>] [-SinArranque]
# - Instala Python 3.12 con winget si falta
# - Copia el programa a %USERPROFILE%\SpotifyVoz
# - Instala librerías y descarga el modelo de voz offline en español
# - Crea el acceso directo de arranque automático con Windows
param([string]$ClientId = '', [switch]$SinArranque)
$ErrorActionPreference = 'Stop'
$src = Split-Path -Parent $MyInvocation.MyCommand.Path
$dst = Join-Path $env:USERPROFILE 'SpotifyVoz'

function Find-Python {
  foreach ($c in @("$env:LOCALAPPDATA\Programs\Python\Python312\python.exe",
                   "$env:LOCALAPPDATA\Programs\Python\Python313\python.exe",
                   "$env:LOCALAPPDATA\Programs\Python\Python311\python.exe")) {
    if (Test-Path $c) { return $c }
  }
  $cmd = Get-Command python.exe -ErrorAction SilentlyContinue |
    Where-Object { $_.Source -notlike '*WindowsApps*' } | Select-Object -First 1
  if ($cmd) { return $cmd.Source }
  return $null
}

Write-Host '== 1/5 Python'
$py = Find-Python
if (-not $py) {
  Write-Host 'Python no encontrado: instalando Python 3.12 con winget...'
  winget install -e --id Python.Python.3.12 --scope user --silent --accept-package-agreements --accept-source-agreements
  $py = Find-Python
  if (-not $py) { throw 'No se pudo instalar Python. Instalalo desde python.org y repite.' }
}
$pyw = Join-Path (Split-Path $py) 'pythonw.exe'
& $py --version

Write-Host "== 2/5 Copiando programa a $dst"
New-Item -ItemType Directory -Force $dst | Out-Null
Copy-Item "$src\spotify_voz.py", "$src\requirements.txt", "$src\desinstalar.ps1" $dst -Force

Write-Host '== 3/5 Librerias (vosk, sounddevice, SpeechRecognition, spotipy)'
& $py -m pip install --disable-pip-version-check -q --upgrade -r "$dst\requirements.txt"
if ($LASTEXITCODE -ne 0) { throw 'pip fallo' }

Write-Host '== 4/5 Configuracion y modelo de voz offline'
& $py "$dst\spotify_voz.py" --preparar
if ($ClientId) { & $py "$dst\spotify_voz.py" --client-id $ClientId }

if (-not $SinArranque) {
  Write-Host '== 5/5 Arranque automatico con Windows'
  $startup = [Environment]::GetFolderPath('Startup')
  $lnk = (New-Object -ComObject WScript.Shell).CreateShortcut("$startup\Spotify por voz.lnk")
  $lnk.TargetPath = $pyw
  $lnk.Arguments = "`"$dst\spotify_voz.py`""
  $lnk.WorkingDirectory = $dst
  $lnk.Save()
  Write-Host "Acceso directo creado en $startup"
}
Write-Host ''
Write-Host "LISTO. Programa en $dst"
Write-Host 'Falta: poner tu Client ID y conectar Spotify una vez:'
Write-Host "  & `"$py`" `"$dst\spotify_voz.py`" --client-id TU_CLIENT_ID"
