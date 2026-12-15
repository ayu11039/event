@echo off
chcp 65001 > nul
cd /d "%~dp0"
title Oshi-Katsu Yearbook

echo ================================================
echo   OSHI-KATSU YEARBOOK
 echo   初回起動時は必要なライブラリを自動で準備します。
echo ================================================

where py > nul 2>&1
if %errorlevel%==0 (
  py -3 -m venv .venv
) else (
  where python > nul 2>&1
  if errorlevel 1 (
    echo Python 3 が見つかりません。Python 3.10 以降をインストールしてください。
    pause
    exit /b 1
  )
  python -m venv .venv
)

call .venv\Scripts\activate.bat
if errorlevel 1 (
  echo 仮想環境を起動できませんでした。
  pause
  exit /b 1
)

python -m pip install --disable-pip-version-check -r requirements.txt
if errorlevel 1 (
  echo ライブラリのインストールに失敗しました。ネットワークを確認してください。
  pause
  exit /b 1
)

set OPEN_BROWSER=1
python app.py
pause
