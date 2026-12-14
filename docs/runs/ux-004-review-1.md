Controller review-1 of ux-004. Good: A2-A5 fixes, panels x menu-style tests, default-follow unit tests, the vite/target crash cause. But A1's real-app test does not prove Hoai's bug is fixed and was weakened from the task:

1. device-switch.spec.ts only asserts `engine_running == true` and that settings saved deviceId B. That was ALSO true
   in Hoai's bug (setting saved, engine running, sound still on the old endpoint). It never plays and never checks
   which endpoint is open. Required:
   - Expose the endpoint the engine actually has open (e.g. `engine_status` -> { openDeviceId, openDeviceName,
     state, positionMs }) and show it in Settings/Signal path ("Playing on: ...") so the UI tells the truth.
   - Real-app test: play a fixture track on VB-CABLE endpoint A (both VB endpoints are virtual and silent unless
     something records CABLE Output - safe; never use Hoai's Senary endpoints), wait for position > 1 s, switch to
     endpoint B via the real Settings UI + Apply, then assert openDeviceId == B, playback still playing, position
     kept within ~1 s (not restarted at 0), no raw error. Also verify from the Windows side that a render session for
     lyra.exe is active on endpoint B and not on A (IAudioSessionManager2 enumerate / peak meter > 0 on B), using a
     small PowerShell/C# helper like target\cc-runs\hw-002\vol.ps1 in the main repo.
   - Same test for "Default device" mode: simulate is not allowed (never change the Windows default) - so cover it
     with the unit tests you added, and state that in the report.
2. Restore the test name/intent from the task ("re-opens the stream on it, keeping position").
3. The skipped real-app test is the hardware device-removal placeholder - fine, keep it listed.
4. Mid-playback loss policy: leave as is (pause + auto-return); the controller is asking Hoai.

Then all Release gates, contact sheet (open the a1 shot + every M2/M3 panel shot at full size, list them),
installer last, update report.md. Commit in small steps; no push.
