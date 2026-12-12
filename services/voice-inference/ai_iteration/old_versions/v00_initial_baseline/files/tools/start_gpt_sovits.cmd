@echo off
rem ===========================================================================
rem  Start local GPT-SoVITS (port 9880) for the Mote voice panel.
rem
rem  Why this wrapper exists (both issues are machine-specific, not obvious):
rem   1) torchaudio 2.11 loads torchcodec, whose FFmpeg DLLs are missing in the
rem      gptsovits conda env. We inject a sitecustomize patch that swaps
rem      torchaudio.load for a soundfile implementation. No source change to
rem      GPT-SoVITS itself.
rem   2) fast_langdetect's fasttext model cannot be loaded from the Chinese
rem      user-name TEMP path. Pointing TMP/TEMP at an ASCII directory fixes it.
rem
rem  Keep this file ASCII-only so cmd.exe code page cannot garble it.
rem ===========================================================================
setlocal

set "GS_ROOT=D:\GPT-SoVITS"
set "VOICE=D:\mote\services\voice-inference"
set "PATCH_DIR=%VOICE%\.tmp_rvc_distill\torchaudio_sf_patch"
set "ASCII_TMP=%VOICE%\.tmp_rvc_distill\tmpascii"
set "PY=%GS_ROOT%\.venv\Scripts\python.exe"
if not exist "%PY%" set "PY=D:\miniconda3\envs\gptsovits\python.exe"
set "CFG=%GS_ROOT%\configs\tts_infer_dfy.yaml"

if not exist "%PY%" (
  echo [ERR] GPT-SoVITS python not found. Check D:\miniconda3\envs\gptsovits
  exit /b 1
)
if not exist "%CFG%" (
  echo [ERR] config not found: %CFG%
  exit /b 1
)
if not exist "%PATCH_DIR%\sitecustomize.py" (
  echo [WARN] torchaudio patch missing: %PATCH_DIR%
  echo        Starting anyway; reference-audio loading may fail.
)

if not exist "%ASCII_TMP%" mkdir "%ASCII_TMP%"

set "PYTHONPATH=%PATCH_DIR%"
set "TMP=%ASCII_TMP%"
set "TEMP=%ASCII_TMP%"

echo [1/2] python  = %PY%
echo [2/2] config  = %CFG%
echo Listening on http://127.0.0.1:9880  (first sentence may take 50-100s)

cd /d "%GS_ROOT%"
"%PY%" api_v2.py -a 127.0.0.1 -p 9880 -c "configs/tts_infer_dfy.yaml"

endlocal
