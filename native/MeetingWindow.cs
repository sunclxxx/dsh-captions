using System;
using System.Collections.Generic;
using System.Drawing;
using System.Windows.Forms;

namespace DshCaptions
{
    // An ordinary double-buffered window. Changing text never changes the HWND bounds.
    internal class MeetingPanel : Form
    {
        protected readonly float ScaleFactor;
        protected readonly Font Heading, Body, Small;
        private Point _grab;
        private bool _dragging;

        protected int Px(int value) { return (int)Math.Round(value * ScaleFactor); }
        protected override bool ShowWithoutActivation { get { return true; } }
        protected override CreateParams CreateParams
        {
            get
            {
                var cp = base.CreateParams;
                cp.ExStyle |= 0x08000080; // WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW
                return cp;
            }
        }

        protected MeetingPanel(int w, int h)
        {
            AutoScaleMode = AutoScaleMode.None;
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            TopMost = true;
            DoubleBuffered = true;
            StartPosition = FormStartPosition.Manual;
            var area = Screen.PrimaryScreen.WorkingArea;
            Location = area.Location;
            ScaleFactor = Win32.GetDpiScale(Handle);
            if (ScaleFactor < .5f) ScaleFactor = 1f;
            Heading = new Font("Microsoft YaHei UI", Px(14), FontStyle.Bold, GraphicsUnit.Pixel);
            Body = new Font("Microsoft YaHei UI", Px(14), GraphicsUnit.Pixel);
            Small = new Font("Microsoft YaHei UI", Px(12), GraphicsUnit.Pixel);
            int gap = Px(32);
            Size = new Size(Math.Min(Px(w), area.Width - 2 * gap), Math.Min(Px(h), area.Height - 2 * gap));
            Location = new Point(area.Right - Width - gap, area.Top + gap);
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            if (e.Button != MouseButtons.Left || e.Y > Px(44) || e.X > Width - Px(90)) return;
            _grab = e.Location;
            Capture = _dragging = true;
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            if (!_dragging || !Capture) return;
            Point cursor = Cursor.Position;
            var area = Screen.FromPoint(cursor).WorkingArea;
            Location = new Point(Math.Max(area.Left, Math.Min(area.Right - Width, cursor.X - _grab.X)),
                                 Math.Max(area.Top, Math.Min(area.Bottom - Height, cursor.Y - _grab.Y)));
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            bool clicked = !_dragging && e.Button == MouseButtons.Left;
            Capture = _dragging = false;
            if (clicked) ClickAt(e.Location);
        }
        protected virtual void ClickAt(Point p) { }
        protected override void OnMouseCaptureChanged(EventArgs e) { if (!Capture) _dragging = false; }

        protected void LabelText(Graphics g, string value, Font font, Color color, Rectangle rect, bool wrap = false)
        {
            TextRenderer.DrawText(g, value, font, rect, color, TextFormatFlags.NoPrefix |
                TextFormatFlags.EndEllipsis | TextFormatFlags.NoPadding |
                (wrap ? TextFormatFlags.WordBreak : TextFormatFlags.SingleLine | TextFormatFlags.VerticalCenter));
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                Heading.Dispose();
                Body.Dispose();
                Small.Dispose();
            }
            base.Dispose(disposing);
        }
    }

    internal sealed class MeetingWindow : MeetingPanel
    {
        private readonly Timer _clock = new Timer { Interval = 1000 };
        private IList<RenderItem> _items = new List<RenderItem>();
        private string _title, _hint, _badge;
        private long _started;
        private Color _ink, _muted, _accent, _line, _red;
        private Rectangle EndButton { get { return new Rectangle(Width - Px(69), Px(7), Px(57), Px(30)); } }

        public MeetingWindow() : base(388, 280)
        {
            Text = "DSH 会议纪要";
            _clock.Tick += delegate { Invalidate(new Rectangle(0, 0, Width, Px(43))); };
            _clock.Start();
        }

        public void SetTheme(bool dark)
        {
            BackColor = dark ? Color.FromArgb(30, 34, 42) : Color.FromArgb(251, 252, 254);
            _ink = dark ? Color.WhiteSmoke : Color.FromArgb(28, 36, 50);
            _muted = dark ? Color.FromArgb(171, 184, 205) : Color.FromArgb(89, 101, 123);
            _accent = dark ? Color.FromArgb(126, 201, 255) : Color.FromArgb(17, 93, 169);
            _line = dark ? Color.FromArgb(61, 69, 83) : Color.FromArgb(219, 225, 233);
            _red = dark ? Color.LightSalmon : Color.FromArgb(190, 49, 61);
            Win32.ApplyWin11PopupStyle(Handle, dark, _line);
            Invalidate();
        }

        public void Display(IList<RenderItem> entries, string hint, string title, string badge, long started)
        {
            _items = entries;
            _hint = hint;
            _title = String.IsNullOrWhiteSpace(title) ? "会议纪要" : title;
            _badge = badge;
            _started = started;
            Invalidate();
        }

        protected override void ClickAt(Point p)
        {
            if (EndButton.Contains(p)) IpcOut.SendSimple("request_end_meeting");
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                IpcOut.SendSimple("request_end_meeting");
            }
            base.OnFormClosing(e);
        }

        protected override void OnPaint(PaintEventArgs e)
        {
            var g = e.Graphics;
            int x = Px(17), w = Width - 2 * x, bottom = Height - Px(36);
            using (var pen = new Pen(_line))
            {
                g.DrawLine(pen, x, Px(44), Width - x, Px(44));
                g.DrawLine(pen, x, bottom, Width - x, bottom);
            }
            using (var brush = new SolidBrush(_red)) g.FillEllipse(brush, x, Px(18), Px(8), Px(8));
            var elapsed = TimeSpan.FromMilliseconds(_started > 0 ?
                Math.Max(0, (DateTime.UtcNow.Ticks - 621355968000000000L) / 10000 - _started) : 0);
            LabelText(g, _title, Heading, _ink, new Rectangle(Px(34), 0, Width - Px(192), Px(44)));
            LabelText(g, elapsed.ToString(@"hh\:mm\:ss"), Small, _muted, new Rectangle(Width - Px(147), 0, Px(73), Px(44)));
            LabelText(g, "结束记录", Small, _red, EndButton);
            LabelText(g, _badge ?? "", Small, _muted, new Rectangle(x, bottom, w, Height - bottom));
            int y = Px(54);
            if (_items.Count == 0)
                LabelText(g, String.IsNullOrEmpty(_hint) ? "等待会议发言…" : _hint, Body, _muted, new Rectangle(x, y, w, bottom - y), true);

            // Latest utterance stays at a fixed reading position, older lines fill the remaining space.
            for (int i = _items.Count - 1; i >= 0 && bottom - y >= Px(51); i--)
            {
                var row = _items[i];
                bool latest = i == _items.Count - 1;
                string name = String.IsNullOrEmpty(row.speaker) ? (row.isLive ? "正在听写" : "发言") : row.speaker;
                if (row.pending) name += "  ·  翻译中";
                if (!String.IsNullOrEmpty(row.error)) name += "  ·  翻译失败";
                LabelText(g, name, Small, _muted, new Rectangle(x, y, w, Px(20)));
                y += Px(23);
                foreach (var s in new [] { row.sourceText, row.translatedText })
                {
                    if (String.IsNullOrEmpty(s) || bottom - y < Px(22)) continue;
                    int height = TextRenderer.MeasureText(g, s, Body, new Size(w, Int32.MaxValue),
                        TextFormatFlags.NoPadding | TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix).Height;
                    height = Math.Min(Math.Min(height, Body.Height * (latest ? 3 : 1)), bottom - y - Px(3));
                    LabelText(g, s, Body, !latest ? _muted : (s == row.sourceText ? _ink : _accent),
                        new Rectangle(x, y, w, height), true);
                    y += height + Px(4);
                }
                y += Px(9);
            }
        }
        protected override void Dispose(bool disposing)
        {
            if (disposing) _clock.Dispose();
            base.Dispose(disposing);
        }
    }
}
