using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Automation;
using System.Windows.Forms;
using System.Web.Script.Serialization;

namespace DshCaptions
{
    internal sealed class MeetingPrompt : MeetingPanel
    {
        private readonly Rectangle _yes, _no;
        private string _notice;
        public MeetingPrompt(string notice) : base(370, 163)
        {
            Text = "DSH 入会提醒";
            BackColor = Color.FromArgb(250, 252, 255);
            _notice = notice;
            _yes = new Rectangle(Width - Px(126), Px(112), Px(108), Px(34));
            _no = new Rectangle(Width - Px(232), Px(112), Px(96), Px(34));
            Win32.ApplyWin11PopupStyle(Handle, false, Color.FromArgb(214, 223, 236));
        }

        public void UpdateNotice(string notice)
        {
            _notice = notice;
            Invalidate();
        }

        protected override bool ActionAt(Point p) { return _yes.Contains(p) || _no.Contains(p); }

        protected override void ClickAt(Point p)
        {
            if (_yes.Contains(p)) IpcOut.SendSimple("meeting_accept");
            if (_yes.Contains(p) || _no.Contains(p)) Close();
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            var g = e.Graphics;
            LabelText(g, "已进入腾讯会议，开启会议纪要？", Heading, Color.FromArgb(25, 36, 51),
                new Rectangle(Px(18), Px(10), Width - Px(36), Px(31)));
            LabelText(g, _notice, Small, Color.FromArgb(73, 90, 116),
                new Rectangle(Px(18), Px(46), Width - Px(36), Px(62)), true);
            using (var brush = new SolidBrush(Color.FromArgb(23, 93, 177))) g.FillRectangle(brush, _yes);
            var yes = _yes; yes.Offset(Px(23), 0);
            var no = _no; no.Offset(Px(14), 0);
            LabelText(g, "开始记录", Body, Color.White, yes);
            LabelText(g, "暂不开启", Body, Color.DimGray, no);
        }
    }

    // This process exists independently of the overlay and never opens the audio bridge.
    internal sealed class StandbyTray : IDisposable
    {
        [DllImport("user32.dll")] private static extern bool DestroyIcon(IntPtr icon);
        private readonly ContextMenuStrip _menu = new ContextMenuStrip();
        private readonly NotifyIcon _tray;
        private readonly Icon _icon;
        private readonly ToolStripMenuItem _bar, _meeting, _monitor, _quit;

        private static Icon TrayIcon()
        {
            using (var bitmap = new Bitmap(32, 32))
            {
                using (var g = Graphics.FromImage(bitmap))
                    UiDraw.DrawBrandIcon(g, 0, 0, 32, false, 1f);
                IntPtr handle = bitmap.GetHicon();
                try { return (Icon)Icon.FromHandle(handle).Clone(); }
                finally { DestroyIcon(handle); }
            }
        }

        private ToolStripMenuItem Item()
        {
            var item = new ToolStripMenuItem();
            item.Click += delegate {
                IpcOut.Send(new Dictionary<string, object> { { "type", "tray_action" }, { "action", item.Tag } });
            };
            _menu.Items.Add(item);
            return item;
        }

        public StandbyTray()
        {
            _icon = TrayIcon();
            _meeting = Item();
            _bar = Item();
            _menu.Items.Add(new ToolStripSeparator());
            _monitor = Item();
            _quit = Item();
            _tray = new NotifyIcon { Icon = _icon, ContextMenuStrip = _menu };
            _tray.MouseClick += delegate(object sender, MouseEventArgs e) {
                if (e.Button == MouseButtons.Left) _menu.Show(Cursor.Position);
            };
        }

        public void Sync(bool recording, bool captions, bool monitor)
        {
            _tray.Text = "DSH 字幕与会议 · " + (recording ? "会议记录中" : captions ? "字幕已开启" :
                (monitor ? "后台待命，腾讯会议提醒已开" : "后台待命，入会提醒已关"));
            _meeting.Text = recording ? "结束会议记录" : "开始会议纪要";
            _meeting.Tag = recording ? "end_meeting" : "start_meeting";
            _bar.Text = captions ? "关闭字幕栏" : "显示字幕栏";
            _bar.Tag = captions ? "hide" : "show";
            _bar.Enabled = !recording;
            _monitor.Text = "腾讯会议入会提醒";
            _monitor.Checked = monitor;
            _monitor.Tag = monitor ? "monitor_off" : "monitor_on";
            _quit.Text = "关闭字幕并退出待命";
            _quit.Tag = "quit";
            _quit.Enabled = !recording;
            _tray.Visible = true;
        }

        public void Dispose()
        {
            _tray.Visible = false;
            _tray.Dispose();
            _menu.Dispose();
            _icon.Dispose();
        }
    }

    // Separate process so an unresponsive third-party accessibility tree cannot stall captions.
    internal static class MeetingWatch
    {
        private delegate bool Callback(IntPtr hwnd, IntPtr param);
        [DllImport("user32.dll")] private static extern bool EnumWindows(Callback callback, IntPtr param);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int size);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] private static extern int GetClassName(IntPtr hwnd, StringBuilder text, int size);

        private static bool Excluded(string title)
        {
            return Regex.IsMatch(title, "预定|预订|预约|入会前|加入会议|会议列表|会议详情|会议设置|历史会议|登录|测试音频|Join Meeting|Settings|Schedule|Pre.?join",
                RegexOptions.IgnoreCase);
        }

        internal static bool LooksLikeMeeting(string title, string cls, bool controls)
        {
            if (Excluded(title)) return false;
            if (controls) return true;
            if (Regex.IsMatch(cls, @"^(?:TX|WeMeet|VooV)?(?:InMeeting|Conference|Meeting)(?:Main)?(?:Window|Wnd|Frame)(?:Class)?$", RegexOptions.IgnoreCase))
                return true;
            return Regex.IsMatch(title, @"会议中(?!心)|会议号\s*[:：]?\s*\d{3}[- ]?\d{3}[- ]?\d{3}|(?:腾讯会议|VooV Meeting).*\d{3}[- ]\d{3}[- ]\d{3}|In Meeting", RegexOptions.IgnoreCase);
        }

        private static bool HasVisibleControl(AutomationElement root, params string[] values)
        {
            var names = new List<Condition>();
            foreach (var name in values)
                names.Add(new PropertyCondition(AutomationElement.NameProperty, name));
            return root.FindFirst(TreeScope.Descendants, new AndCondition(
                new PropertyCondition(AutomationElement.IsOffscreenProperty, false), new OrCondition(names.ToArray()))) != null;
        }

        private static bool HasControls(IntPtr hwnd)
        {
            try
            {
                var root = AutomationElement.FromHandle(hwnd);
                return HasVisibleControl(root, "离开会议", "结束会议", "退出会议", "Leave Meeting", "End Meeting") ||
                    (HasVisibleControl(root, "离开", "结束", "Leave", "End") &&
                     HasVisibleControl(root, "解除静音", "静音", "开启视频", "关闭视频", "共享屏幕", "Mute", "Unmute", "Share Screen"));
            }
            catch { return false; }
        }

        private static IntPtr Detect(IntPtr known)
        {
            var ids = new HashSet<uint>();
            foreach (var p in Process.GetProcessesByName("wemeetapp"))
                using (p) { ids.Add((uint)p.Id); }
            if (ids.Count == 0) return IntPtr.Zero;
            var candidates = new List<IntPtr>();
            EnumWindows(delegate(IntPtr hwnd, IntPtr unused) {
                uint pid;
                Win32.GetWindowThreadProcessId(hwnd, out pid);
                if (ids.Contains(pid) && Win32.IsWindowVisible(hwnd)) candidates.Add(hwnd);
                return true;
            }, IntPtr.Zero);
            if (known != IntPtr.Zero && candidates.Remove(known)) candidates.Insert(0, known);
            foreach (var hwnd in candidates)
            {
                var title = new StringBuilder(256);
                var cls = new StringBuilder(120);
                GetWindowText(hwnd, title, title.Capacity);
                GetClassName(hwnd, cls, cls.Capacity);
                string text = title.ToString();
                if (Excluded(text)) continue;
                if (LooksLikeMeeting(text, cls.ToString(), false) || (text.Length > 0 && HasControls(hwnd))) return hwnd;
            }
            return IntPtr.Zero;
        }

        private static MeetingPrompt _prompt;
        private static bool _active, _notified;
        private static volatile bool _monitor;
        private static string _notice;
        private static DateTime _expiry;
        private static int _hits, _misses;
        private static void Dismiss()
        {
            if (_prompt != null && !_prompt.IsDisposed) _prompt.Close();
            _prompt = null;
        }

        private static void Observe(bool inCall)
        {
            if (!inCall)
            {
                _hits = 0;
                if (++_misses >= 4) { _notified = false; Dismiss(); }
                return;
            }
            _misses = 0;
            if (++_hits < 2 || _notified || _notice == null) return;
            _notified = true;
            if (_active) return;
            _expiry = DateTime.UtcNow.AddSeconds(40);
            _prompt = new MeetingPrompt(_notice);
            _prompt.Show();
        }

        public static void Run()
        {
            using (var dispatcher = new Control())
            using (var tray = new StandbyTray())
            using (var timer = new System.Windows.Forms.Timer { Interval = 1000 })
            {
                var handle = dispatcher.Handle;
                bool ready = false;
                timer.Tick += delegate { if (_prompt != null && DateTime.UtcNow > _expiry) Dismiss(); };
                timer.Start();
                var reader = new Thread(delegate() {
                    try
                    {
                        var serializer = new JavaScriptSerializer();
                        using (var stream = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8))
                        {
                            string line;
                            while ((line = stream.ReadLine()) != null)
                            {
                                Dictionary<string, object> state;
                                try { state = serializer.Deserialize<Dictionary<string, object>>(line); }
                                catch { continue; }
                                if (state == null || !state.ContainsKey("active") || !state.ContainsKey("monitor") ||
                                    !state.ContainsKey("captions") || !state.ContainsKey("notice")) continue;
                                dispatcher.BeginInvoke((MethodInvoker)delegate {
                                    _active = Object.Equals(state["active"], true);
                                    _monitor = Object.Equals(state["monitor"], true);
                                    _notice = state["notice"] as string;
                                    tray.Sync(_active, Object.Equals(state["captions"], true), _monitor);
                                    if (!_monitor)
                                    {
                                        _hits = _misses = 0;
                                        _notified = false;
                                        Dismiss();
                                    }
                                    else if (_active) { if (_hits > 0) _notified = true; Dismiss(); }
                                    else if (_prompt != null && !_prompt.IsDisposed) _prompt.UpdateNotice(_notice);
                                    if (!ready) { ready = true; IpcOut.SendSimple("watch_ready"); }
                                });
                            }
                        }
                    }
                    catch { }
                    try { dispatcher.BeginInvoke((MethodInvoker)delegate { Dismiss(); Application.ExitThread(); }); } catch { }
                });
                reader.IsBackground = true;
                reader.Start();
                var scanner = new Thread(delegate() {
                    IntPtr known = IntPtr.Zero;
                    for (;;)
                    {
                        try
                        {
                            if (_monitor)
                            {
                                known = Detect(known);
                                bool found = known != IntPtr.Zero;
                                dispatcher.BeginInvoke((MethodInvoker)delegate { if (_monitor) Observe(found); });
                            }
                            else known = IntPtr.Zero;
                        }
                        catch { }
                        Thread.Sleep(3000);
                    }
                });
                scanner.SetApartmentState(ApartmentState.MTA);
                scanner.IsBackground = true;
                scanner.Start();
                Application.Run();
            }
        }
    }
}
