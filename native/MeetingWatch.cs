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
            using (var timer = new System.Windows.Forms.Timer { Interval = 1000 })
            {
                var handle = dispatcher.Handle;
                timer.Tick += delegate { if (_prompt != null && DateTime.UtcNow > _expiry) Dismiss(); };
                timer.Start();
                var reader = new Thread(delegate() {
                    try
                    {
                        using (var stream = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8))
                        {
                            string line;
                            while ((line = stream.ReadLine()) != null)
                            {
                                string value = line;
                                dispatcher.BeginInvoke((MethodInvoker)delegate {
                                    _active = value == "active";
                                    if (!_active)
                                    {
                                        _notice = value;
                                        if (_prompt != null && !_prompt.IsDisposed) _prompt.UpdateNotice(value);
                                    }
                                    if (_active) { if (_hits > 0) _notified = true; Dismiss(); }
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
                            known = Detect(known);
                            bool found = known != IntPtr.Zero;
                            dispatcher.BeginInvoke((MethodInvoker)delegate { Observe(found); });
                        }
                        catch { }
                        Thread.Sleep(3000);
                    }
                });
                scanner.SetApartmentState(ApartmentState.MTA);
                scanner.IsBackground = true;
                scanner.Start();
                IpcOut.SendSimple("watch_ready");
                Application.Run();
            }
        }
    }
}
