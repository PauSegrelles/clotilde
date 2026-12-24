# Quita el autoarranque y para el proceso en segundo plano.
$startup = [Environment]::GetFolderPath('Startup')
Remove-Item "$startup\Spotify por voz.lnk" -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "Name='pythonw.exe'" |
  Where-Object { $_.CommandLine -like '*spotify_voz.py*' } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Write-Host 'Autoarranque eliminado.'
