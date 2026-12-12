# Windows PowerShell 5.1. Two SAPI voices, in-memory PCM. No audio output or capture.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Speech
$synth = New-Object System.Speech.Synthesis.SpeechSynthesizer
$root = if ($env:DSH_HOME) { $env:DSH_HOME } else { Join-Path $HOME '.dsh' }
$exe = Join-Path $root 'dsh-captions\speaker-v1\Scripts\python.exe'
$module = Join-Path $PSScriptRoot '..\native\speakers.py'
try {
    $names = @($synth.GetInstalledVoices().VoiceInfo.Name)
    if ($names.Length -lt 2) { throw 'Two installed SAPI voices required' }
    $fmt = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000,16,1)
    $lines = foreach ($i in @(0,1,0,1)) {
        $synth.SelectVoice($names[$i])
        $output = New-Object IO.MemoryStream
        $synth.SetOutputToAudioStream($output, $fmt)
        $synth.Speak('We will discuss our project schedule and the new product at the meeting tomorrow.')
        $synth.SetOutputToNull()
        [Convert]::ToBase64String($output.ToArray())
        $output.Dispose()
    }
} finally { $synth.Dispose() }

$test = @'
import sys, base64, runpy, numpy as np
api = runpy.run_path(sys.argv[1])
voices = api['Voices']()
assert voices.classify(np.zeros(32000, dtype=np.float32)) is None
samples = [np.frombuffer(base64.b64decode(line), dtype='<i2').astype(np.float32) / 32768 for line in sys.stdin]
print('Sample lengths:', [len(s) for s in samples])
def vector(s):
    v = api['Voices']()
    v.classify(s)
    return v.profiles[0]
print('Cosine:', vector(samples[0]) @ vector(samples[1]))
labels = [voices.classify(sample) for sample in samples]
print('Synthetic utterances:', labels)
windows = api['Windows'](api['Voices']())
events = []
api['Windows'].emit.__globals__['send'] = lambda kind, **row: events.append(row)
clock = 0
for sample in samples:
    for start in range(0, len(sample) - 1599, 1600):
        clock += 100
        windows.add(clock, sample[start:start + 1600])
    clock += 500
    windows.add(clock, None)
print('Sliding windows:', [e['number'] for e in events])
assert labels == [1, 2, 1, 2]
assert len(events) >= 4 and len({e['number'] for e in events}) >= 2
assert all(e['start'] < e['end'] and len(e) == 3 for e in events)
'@
$lines | & $exe -I -B -c $test $module
if ($LASTEXITCODE -ne 0) { throw 'Speaker smoke test failed' }
