# Execute the real WinForms implementation without starting any transcription or audio.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
$asm = [Reflection.Assembly]::LoadFrom($env:DSH_CAPTIONS_TEST_EXE)
$win = $asm.GetType('DshCaptions.Win32', $true)
$win.GetMethod('EnableDpiAwareness').Invoke($null, @())
$type = $asm.GetType('DshCaptions.CaptionOverlayForm', $true)
$private = [Reflection.BindingFlags]'Instance,NonPublic'
function Get-OverlayField([string]$field) { $type.GetField($field,$private).GetValue($form) }
function Assert-WindowCondition([bool]$ok, [string]$detail) { if (!$ok) { throw $detail } }
$render = $type.GetMethod('RenderLayered')
$watch = $asm.GetType('DshCaptions.MeetingWatch', $true)
$detect = $watch.GetMethod('LooksLikeMeeting',[Reflection.BindingFlags]'Static,NonPublic')
foreach ($case in @(
    @('腾讯会议','QtWindow',$false,$false),
    @('会议中心','QtWindow',$false,$false),
    @('加入会议','QtWindow',$true,$false),
    @('会议列表','MeetingWindow',$false,$false),
    @('会议号 123-123-123','QtWindow',$false,$true),
    @('腾讯会议','QtWindow',$true,$true),
    @('Weekly','ConferenceWindow',$false,$true)
)) {
    Assert-WindowCondition ($detect.Invoke($null,$case[0..2]) -eq $case[3]) 'Incorrect meeting window classification'
}
$observe = $watch.GetMethod('Observe',[Reflection.BindingFlags]'Static,NonPublic')
$prompt = $watch.GetField('_prompt',[Reflection.BindingFlags]'Static,NonPublic')
$watch.GetField('_notice',[Reflection.BindingFlags]'Static,NonPublic').SetValue($null,'Offline test')
$observe.Invoke($null,@($true))
Assert-WindowCondition ($null -eq $prompt.GetValue($null)) 'Prompt appeared after a single hit'
$observe.Invoke($null,@($true))
$popup = $prompt.GetValue($null)
Assert-WindowCondition ($popup.Visible) 'Missing prompt'
$popup.Close()
$observe.Invoke($null,@($true))
Assert-WindowCondition (!$prompt.GetValue($null).Visible) 'Reprompted within one meeting'
foreach ($step in 1..4) { $observe.Invoke($null,@($false)) }
Assert-WindowCondition ($null -eq $prompt.GetValue($null)) 'Prompt did not reset on leave'

$form = [Activator]::CreateInstance($type, [object[]]@([Action]{},[Action]{}))
try {
    $form.SetPresentation($true)
    $handle = $form.Handle
    $config = [Activator]::CreateInstance($asm.GetType('DshCaptions.OverlayConfig'),$true)
    $config.overlayWidth = 610
    $config.overlayX = 120
    $config.overlayY = 140
    $form.UpdateConfig($config)
    $items = [Activator]::CreateInstance($type.GetMethod('UpdateContent').GetParameters()[0].ParameterType)
    $item = [Activator]::CreateInstance($asm.GetType('DshCaptions.RenderItem'),$true)
    $item.sourceText = 'Short phrase'
    $item.translatedText = '短句'
    $items.Add($item)
    $form.UpdateContent($items, '', $true, 'Test', '1', 0)
    [Windows.Forms.Application]::DoEvents()
    $panel = Get-OverlayField '_meeting'
    $area = [Windows.Forms.Screen]::PrimaryScreen.WorkingArea
    $bounds = $panel.Bounds
    $gap = $area.Right - $bounds.Right
    Assert-WindowCondition (!$form.Visible -and $panel.Visible) 'Both overlays visible'
    Assert-WindowCondition ($gap -ge 24 -and $gap -eq $bounds.Top - $area.Top) 'Incorrect top-right inset'
    $panel.Left -= 19
    $bounds = $panel.Bounds
    foreach ($i in 1..120) {
        $item.sourceText = 'Test ' * $i
        $form.UpdateContent($items,'',$true,'Test','2',0)
        if ($i % 20 -eq 0) { [Windows.Forms.Application]::DoEvents() }
        Assert-WindowCondition ($panel.Bounds -eq $bounds -and !$form.Visible) 'Panel jumped during streaming'
    }

    $item.sourceText = 'Short phrase'
    $form.UpdateContent($items,'',$false,'','',0)
    [Windows.Forms.Application]::DoEvents()
    Assert-WindowCondition ($form.Visible -and $panel.IsDisposed) 'Caption restoration failed'
    $initial = $form.Bounds
    Assert-WindowCondition ($initial.Left -eq 120 -and $initial.Top -eq 140) "Incorrect custom bounds $initial"
    $surface = Get-OverlayField '_surface'
    $hover = $type.GetField('_hovered',$private)
    foreach ($i in 1..20) {
        $hover.SetValue($form,($i % 2 -eq 1))
        $render.Invoke($form,@($false))
        Assert-WindowCondition ($form.Bounds -eq $initial) 'Hover moved the caption window'
        Assert-WindowCondition ([object]::ReferenceEquals($surface,(Get-OverlayField '_surface'))) 'Reallocated same-size bitmap'
    }

    $item.sourceText = 'Longer caption ' * 8
    $render.Invoke($form,@($false))
    [Windows.Forms.Application]::DoEvents()
    $large = $form.Bounds
    Write-Output "Height $((Get-OverlayField '_surface').Height), anchor $(Get-OverlayField '_anchorBottomY'), text length $($item.sourceText.Length), rectangle $large"
    Assert-WindowCondition ($large.Bottom -eq $initial.Bottom -and $large.Height -gt $initial.Height) "Bottom anchor moved $initial $large"
    $item.sourceText = 'Short phrase'
    $render.Invoke($form,@($false))
    Assert-WindowCondition ($form.Bounds -eq $large) 'No shrink delay'
    $item.sourceText = 'Burst'
    foreach ($i in 1..120) {
        $item.sourceText = "Burst $i"
        $form.UpdateContent($items,'',$false,'','',0)
    }
    Assert-WindowCondition ((Get-OverlayField '_frameTimer').Enabled) 'No scheduled refresh'
    Assert-WindowCondition ($form.Bounds -eq $large) 'Burst was rendered inline'
    [Windows.Forms.Application]::DoEvents()
    $config = $config.Clone()
    $config.clickThrough = $true
    $form.UpdateConfig($config)
    Assert-WindowCondition ((Get-OverlayField '_unlockPill').Visible) 'Missing unlock control'
    $form.UpdateContent($items, '', $true, 'Another meeting', '', 0)
    Assert-WindowCondition ($null -eq (Get-OverlayField '_unlockPill')) 'Unlock control remained over the meeting'
    $form.UpdateContent($items, '', $false, '', '', 0)
    Assert-WindowCondition ((Get-OverlayField '_unlockPill').Visible) 'Unlock control did not return'
    Write-Output "Inset $gap. Meeting $bounds. Normal $initial. Expanded $large."
} finally {
    $form.Dispose()
}
