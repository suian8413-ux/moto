@echo off
rem ===========================================================================
rem  Start gsv.cpp (9880 engine + 9882 text sidecar) for the Mote voice panel.
rem
rem  Why this replaces start_gpt_sovits.cmd:
rem   The torch stack (api_v2.py) needs 90s to load and 100s+ per sentence on
rem   this machine (Win11 26H2 + sm_120 GPU-scheduling stalls). gsv.cpp is a pure
rem   C++/ggml+Vulkan reimplementation: ~2.5s to load, ~0.5s per sentence, same
rem   HTTP surface, same trained voice (v5turbo + LoRA merged into the AR/DiT).
rem
rem  Two processes, always start BOTH:
rem    - text_sidecar.py  : text frontend (G2P / pinyin / BERT ids), no torch
rem    - gsv_server.exe   : engine, needs the sidecar for text -> phonemes
rem
rem  Keep this file ASCII-only so cmd.exe code page cannot garble it.
rem ===========================================================================
setlocal

set "VOICE=D:\mote\services\voice-inference"
set "ENGINE=%VOICE%\engines\gsv"
set "MODELS=%VOICE%\models\gsv"
set "GSVSRC=%VOICE%\third_party\gsv_cpp"
set "LOGDIR=%VOICE%\logs"
set "PY=D:\miniconda3\envs\gptsovits\python.exe"

if not exist "%PY%" (
  echo [ERR] python not found: %PY%
  echo       The sidecar needs numpy / onnxruntime / pypinyin / jieba_fast / cn2an / opencc.
  exit /b 1
)
if not exist "%ENGINE%\gsv_server.exe" (
  echo [ERR] engine not found: %ENGINE%\gsv_server.exe
  exit /b 1
)
if not exist "%MODELS%\gsv-ar-q8.gguf" (
  echo [ERR] models not found: %MODELS%
  exit /b 1
)
if not exist "%GSVSRC%\tools\text_sidecar.py" (
  echo [ERR] sidecar not found: %GSVSRC%\tools\text_sidecar.py
  exit /b 1
)
if not exist "%VOICE%\models\g2pw\g2pW.onnx" (
  echo [ERR] G2PW model not found: %VOICE%\models\g2pw
  exit /b 1
)
if not exist "%LOGDIR%" mkdir "%LOGDIR%"

rem --- text frontend: G2PW / BERT tokenizer live inside the project -------
set "GSV_G2PW_MODEL=%VOICE%\models\g2pw"
set "GSV_BERT_DIR=%VOICE%\models\bert_tokenizer"

echo [1/2] starting text sidecar on 127.0.0.1:9882 ...
pushd "%GSVSRC%"
start "gsv sidecar (keep open)" /min cmd /c ""%PY%" tools\text_sidecar.py --port 9882 > "%LOGDIR%\sidecar.log" 2>&1"
popd

rem Wait for the sidecar; it loads ONNX + G2PW, which takes a few seconds.
set /a _i=0
:wait_sidecar
set /a _i+=1
>nul 2>&1 ping -n 2 127.0.0.1
curl -s --max-time 2 -o nul http://127.0.0.1:9882/health && goto sidecar_ok
if %_i% GEQ 60 (
  echo [ERR] sidecar did not come up in 60s. See %LOGDIR%\sidecar.log
  type "%LOGDIR%\sidecar.log" 2>nul
  exit /b 1
)
goto wait_sidecar
:sidecar_ok
echo       sidecar ready.

echo [2/2] starting engine on 127.0.0.1:9880 ...
echo       voice   = %MODELS%\voices\dfy
echo       log     = %LOGDIR%
echo       expect ~2.5s load, then ~0.5s per sentence.
echo.

cd /d "%ENGINE%"
"%ENGINE%\gsv_server.exe" --models "%MODELS%" --device vulkan:0 --port 9880 --sidecar 127.0.0.1:9882 --allow-path "%VOICE%\models" --log-dir "%LOGDIR%"

echo.
echo engine exited. stopping sidecar window ...
taskkill /F /FI "WINDOWTITLE eq gsv sidecar*" >nul 2>&1
endlocal
