# Generate synthetic speech in RAM only. Do not select or change any OS audio endpoint.
param([Parameter(Mandatory)][string]$Work)
$ErrorActionPreference='Stop'
Add-Type -Path "$Work\app\System.Speech.dll"
$voice=[System.Speech.Synthesis.SpeechSynthesizer]::new()
$stream=[IO.MemoryStream]::new()
try{
    $selected=$voice.GetInstalledVoices()|Where-Object {$_.Enabled -and $_.VoiceInfo.Culture.TwoLetterISOLanguageName -eq 'zh'} |Select-Object -First 1
    if(!$selected){Write-Output 'SKIP no installed Chinese SAPI voice';exit 2}
    $voice.SelectVoice($selected.VoiceInfo.Name)
    $voice.SetOutputToWaveStream($stream)
    $voice.Speak('你好，小肥鱼。这是本地合成测试。')
    $voice.SetOutputToNull()
    $wave=$stream.ToArray()
    if($wave.Length -lt 1000 -or [Text.Encoding]::ASCII.GetString($wave,0,4) -ne 'RIFF' -or
       [Text.Encoding]::ASCII.GetString($wave,8,4) -ne 'WAVE'){throw 'Invalid speech result'}
    Write-Output "PASS Chinese SAPI in-memory WAV $($wave.Length) bytes"
}finally{
    $stream.Dispose()
    $voice.Dispose()
}

