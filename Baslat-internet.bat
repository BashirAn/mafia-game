@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo Server başladılır...
start "Mafiya server" cmd /k node server.js
timeout /t 2 >nul
echo.
echo Cloudflare tunnel açılır. Aşağıda "https://....trycloudflare.com" ünvanı çıxacaq.
echo Həmin ünvanı brauzerdə açın və "Yeni oyun yarat" düyməsini sıxın.
echo Bu pəncərəni bağlasanız, internet ünvanı da bağlanacaq.
echo.
"C:\Program Files (x86)\cloudflared\cloudflared.exe" tunnel --no-autoupdate --protocol http2 --url http://localhost:3000
pause
