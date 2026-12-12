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
        protected readonly Font Heading, Small;
        protected Font Body;
        private Point _grab;
        private Rectangle _origin;
        private AnchorStyles _edge;
        private bool _pressed;
        protected bool Adjusting { get; private set; }
        protected virtual bool Resizable { get { return false; } }
        protected virtual int TitleRight { get { return Width - Px(90); } }
        protected virtual bool ActionAt(Point p) { return false; }
        protected virtual void SaveBounds() { }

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
            ResizeRedraw = true;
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

        private AnchorStyles HitEdge(Point p)
        {
            if (!Resizable) return AnchorStyles.None;
            int strip = Px(6);
            var edge = AnchorStyles.None;
            if (p.X < strip) edge |= AnchorStyles.Left;
            if (p.X >= Width - strip) edge |= AnchorStyles.Right;
            if (p.Y < strip) edge |= AnchorStyles.Top;
            if (p.Y >= Height - strip) edge |= AnchorStyles.Bottom;
            if (p.X >= Width - Px(17) && p.Y >= Height - Px(17)) edge = AnchorStyles.Right | AnchorStyles.Bottom;
            return edge;
        }

        private Cursor CursorAt(Point p)
        {
            switch (HitEdge(p))
            {
                case AnchorStyles.Left: case AnchorStyles.Right: return Cursors.SizeWE;
                case AnchorStyles.Top: case AnchorStyles.Bottom: return Cursors.SizeNS;
                case AnchorStyles.Left | AnchorStyles.Bottom:
                case AnchorStyles.Right | AnchorStyles.Top: return Cursors.SizeNESW;
                case AnchorStyles.Left | AnchorStyles.Top:
                case AnchorStyles.Right | AnchorStyles.Bottom: return Cursors.SizeNWSE;
                default: return ActionAt(p) ? Cursors.Hand : p.Y < Px(44) && p.X < TitleRight ? Cursors.SizeAll : Cursors.Default;
            }
        }

        protected override void OnMouseDown(MouseEventArgs e)
        {
            if (e.Button != MouseButtons.Left) return;
            _edge = HitEdge(e.Location);
            _pressed = _edge == AnchorStyles.None && ActionAt(e.Location);
            _grab = PointToScreen(e.Location);
            _origin = Bounds;
            Adjusting = !_pressed && (_edge != AnchorStyles.None || (e.Y <= Px(44) && e.X < TitleRight));
            if (Adjusting || _pressed) Capture = true;
        }

        internal Rectangle ResizeFrom(Rectangle origin, AnchorStyles edge, int dx, int dy, Rectangle area)
        {
            bool left = (edge & AnchorStyles.Left) != 0;
            bool top = (edge & AnchorStyles.Top) != 0;
            int width = origin.Width, height = origin.Height;
            if (left || (edge & AnchorStyles.Right) != 0)
                width = Math.Min(left ? origin.Right - area.Left : area.Right - origin.Left,
                    Math.Max(Px(320), Math.Min(Px(1200), width + (left ? -dx : dx))));
            if (top || (edge & AnchorStyles.Bottom) != 0)
                height = Math.Min(top ? origin.Bottom - area.Top : area.Bottom - origin.Top,
                    Math.Max(Px(220), Math.Min(Px(960), height + (top ? -dy : dy))));
            return new Rectangle(left ? origin.Right - width : origin.Left, top ? origin.Bottom - height : origin.Top, width, height);
        }

        protected override void OnMouseMove(MouseEventArgs e)
        {
            if (!Adjusting || !Capture) { Cursor = CursorAt(e.Location); return; }
            Point cursor = Control.MousePosition;
            int dx = cursor.X - _grab.X, dy = cursor.Y - _grab.Y;
            if (_edge != AnchorStyles.None)
            {
                Bounds = ResizeFrom(_origin, _edge, dx, dy, Screen.FromRectangle(_origin).WorkingArea);
                return;
            }
            var area = Screen.FromPoint(cursor).WorkingArea;
            Location = new Point(Math.Max(area.Left, Math.Min(area.Right - Width, _origin.X + dx)),
                                 Math.Max(area.Top, Math.Min(area.Bottom - Height, _origin.Y + dy)));
        }

        protected override void OnMouseUp(MouseEventArgs e)
        {
            bool clicked = _pressed && e.Button == MouseButtons.Left && ActionAt(e.Location) &&
                Math.Abs(PointToScreen(e.Location).X - _grab.X) < Px(12) && Math.Abs(PointToScreen(e.Location).Y - _grab.Y) < Px(12);
            FinishDrag();
            Capture = false;
            if (clicked) ClickAt(e.Location);
        }
        protected virtual void ClickAt(Point p) { }
        private void FinishDrag()
        {
            bool changed = Adjusting && Bounds != _origin;
            Adjusting = _pressed = false;
            if (changed && !Disposing && !IsDisposed) SaveBounds();
        }
        protected override void OnMouseCaptureChanged(EventArgs e) { if (!Capture) FinishDrag(); }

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

    // A separate, opaque editor stays readable even at minimum panel opacity.
    internal sealed class MeetingAppearance : Form
    {
        private readonly float _dpi;
        private readonly Action<Dictionary<string, object>, bool> _apply;
        private readonly Dictionary<string, DshSlider> _sliders = new Dictionary<string, DshSlider>();
        private readonly Dictionary<string, Label> _values = new Dictionary<string, Label>();
        private readonly Dictionary<string, DshDarkComboBox> _choices = new Dictionary<string, DshDarkComboBox>();
        private readonly Font _font;
        private int S(int n) { return (int)Math.Round(n * _dpi); }
        private Rectangle Box(int x, int y, int w, int h) { return new Rectangle(S(x), S(y), S(w), S(h)); }

        public MeetingAppearance(float dpi, Action<Dictionary<string, object>, bool> apply)
        {
            _dpi = dpi;
            _apply = apply;
            Text = "会议窗外观";
            StartPosition = FormStartPosition.Manual;
            AutoScaleMode = AutoScaleMode.None;
            FormBorderStyle = FormBorderStyle.None;
            ShowInTaskbar = false;
            DoubleBuffered = TopMost = KeyPreview = true;
            Size = new Size(S(322), S(346));
            Font = _font = new Font("Microsoft YaHei UI", S(13), GraphicsUnit.Pixel);
            Caption(Text, 18, 10, 150);
            var done = new DshFlatButton { Text = "完成", DpiScale = dpi, Bounds = Box(242, 10, 62, 27) };
            done.Click += delegate { Close(); };
            Controls.Add(done);
            Slider("meetingWidth", "宽度", 48, 320, 1200);
            Slider("meetingHeight", "高度", 83, 220, 960);
            Slider("meetingOpacity", "不透明度", 118, 20, 100);
            Slider("meetingFontSize", "字号", 153, 12, 32);
            Choice("meetingFontFamily", "字体", 192, new[] {
                new ComboItem("auto", "自动"), new ComboItem("yahei", "微软雅黑"),
                new ComboItem("harmony", "HarmonyOS Sans SC"), new ComboItem("noto", "思源黑体"),
                new ComboItem("serif", "思源宋体") });
            Choice("meetingTheme", "主题", 228, new[] {
                new ComboItem("dsh", "跟随 DSH"), new ComboItem("light", "浅色"), new ComboItem("cinema", "深色") });
            Choice("meetingDisplayMode", "排版", 264, new[] {
                new ComboItem("bilingual-source-first", "双语 · 原文在上"), new ComboItem("bilingual-trans-first", "双语 · 译文在上"),
                new ComboItem("source-only", "仅原文"), new ComboItem("translation-only", "仅译文") });
            var reset = new DshFlatButton { Text = "恢复默认外观和右上角位置", DpiScale = dpi, Bounds = Box(18, 303, 286, 28) };
            reset.Click += delegate {
                var d = new OverlayConfig();
                _apply(new Dictionary<string, object> {
                    { "meetingWidth", d.meetingWidth }, { "meetingHeight", d.meetingHeight },
                    { "meetingX", -1 }, { "meetingY", -1 }, { "meetingOpacity", d.meetingOpacity },
                    { "meetingFontSize", d.meetingFontSize }, { "meetingFontFamily", d.meetingFontFamily },
                    { "meetingTheme", d.meetingTheme }, { "meetingDisplayMode", d.meetingDisplayMode }
                }, true);
            };
            Controls.Add(reset);
            KeyDown += delegate(object sender, KeyEventArgs e) { if (e.KeyCode == Keys.Escape) Close(); };
        }

        private Label Caption(string name, int x, int y, int width)
        {
            var label = new Label { Text = name, Bounds = Box(x, y, width, 27), TextAlign = ContentAlignment.MiddleLeft };
            Controls.Add(label);
            return label;
        }

        private void Slider(string key, string name, int y, int min, int max)
        {
            Caption(name, 18, y, 62);
            var slider = new DshSlider { Name = key, AccessibleName = name, DpiScale = _dpi, Minimum = min, Maximum = max,
                Step = 1, Bounds = Box(83, y, 157, 27) };
            _sliders.Add(key, slider);
            _values.Add(key, Caption("", 246, y, 60));
            slider.ValueChanged += delegate { _apply(new Dictionary<string, object> { { key, slider.Value } }, false); };
            slider.ValueCommitted += delegate { _apply(new Dictionary<string, object> { { key, slider.Value } }, true); };
            Controls.Add(slider);
        }

        private void Choice(string key, string name, int y, ComboItem[] options)
        {
            Caption(name, 18, y, 62);
            var combo = new DshDarkComboBox { Name = key, AccessibleName = name, DpiScale = _dpi, ItemHeight = S(22),
                Bounds = Box(83, y, 221, 28), Font = _font };
            combo.Items.AddRange(options);
            _choices.Add(key, combo);
            combo.SelectionChangeCommitted += delegate {
                var selection = combo.SelectedItem as ComboItem;
                if (selection != null) _apply(new Dictionary<string, object> { { key, selection.Value } }, true);
            };
            Controls.Add(combo);
        }

        private void Value(string key, int n)
        {
            if (!_sliders[key].IsDragging) _sliders[key].Value = n;
            _values[key].Text = n + (key == "meetingOpacity" ? "%" : " px");
        }

        private void SelectValue(string key, string value)
        {
            var combo = _choices[key];
            if (combo.DroppedDown) return;
            foreach (ComboItem item in combo.Items)
                if (item.Value == value) { combo.SelectedItem = item; break; }
        }

        private bool? _dark;
        public void Sync(OverlayConfig cfg, bool dark)
        {
            Value("meetingWidth", cfg.meetingWidth);
            Value("meetingHeight", cfg.meetingHeight);
            Value("meetingOpacity", cfg.meetingOpacity);
            Value("meetingFontSize", cfg.meetingFontSize);
            SelectValue("meetingFontFamily", cfg.meetingFontFamily);
            SelectValue("meetingTheme", cfg.meetingTheme);
            SelectValue("meetingDisplayMode", cfg.meetingDisplayMode);
            if (_dark == dark) return;
            _dark = dark;
            BackColor = dark ? Color.FromArgb(30, 34, 42) : Color.FromArgb(251, 252, 254);
            ForeColor = dark ? Color.WhiteSmoke : Color.FromArgb(28, 36, 50);
            var line = dark ? Color.FromArgb(75, 85, 101) : Color.FromArgb(206, 216, 231);
            var surface = dark ? Color.FromArgb(45, 51, 61) : Color.FromArgb(240, 244, 250);
            var hover = dark ? Color.FromArgb(62, 71, 85) : Color.FromArgb(222, 232, 247);
            foreach (var slider in _sliders.Values)
            {
                slider.Dark = dark;
                slider.TrackColor = slider.ThumbBorderColor = line;
                slider.FillColor = slider.ThumbColor = dark ? Color.LightSkyBlue : Color.FromArgb(17, 93, 169);
            }
            foreach (var combo in _choices.Values)
            {
                combo.OuterBgColor = BackColor;
                combo.SurfaceColor = combo.BackColor = surface;
                combo.TextColor = combo.ForeColor = ForeColor;
                combo.HoverColor = hover;
                combo.BorderColor = line;
            }
            foreach (Control c in Controls)
            {
                var b = c as DshFlatButton;
                if (b == null) continue;
                b.SurfaceColor = surface;
                b.TextColor = ForeColor;
                b.HoverColor = hover;
                b.BorderColor = line;
            }
            Win32.ApplyWin11PopupStyle(Handle, dark, line);
            Invalidate(true);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing) _font.Dispose();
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
        private OverlayConfig _config;
        private readonly bool _returnToBar;
        private MeetingAppearance _editor;
        private bool _dark;
        protected override bool Resizable { get { return true; } }
        protected override int TitleRight { get { return Width - Px(123); } }
        private Rectangle EndButton { get { return new Rectangle(Width - Px(78), Px(7), Px(70), Px(30)); } }
        private Rectangle StyleButton { get { return new Rectangle(Width - Px(123), Px(7), Px(40), Px(30)); } }
        private Rectangle AlternateButton { get { return new Rectangle(Width - Px(102), Height - Px(34), Px(81), Px(26)); } }

        public MeetingWindow(OverlayConfig config, bool returnToBar) : base(388, 280)
        {
            Text = "DSH 会议纪要";
            _returnToBar = returnToBar;
            Configure(config);
            _clock.Tick += delegate { Invalidate(new Rectangle(0, 0, Width, Px(43))); };
            _clock.Start();
        }

        public void Configure(OverlayConfig next)
        {
            var old = _config;
            _config = next.Clone();
            if (!Adjusting && (old == null || old.meetingWidth != next.meetingWidth || old.meetingHeight != next.meetingHeight ||
                old.meetingX != next.meetingX || old.meetingY != next.meetingY))
            {
                bool auto = next.meetingX == -1 && next.meetingY == -1;
                var target = new Rectangle(next.meetingX, next.meetingY, Px(next.meetingWidth), Px(next.meetingHeight));
                var area = (auto ? Screen.PrimaryScreen : Screen.FromRectangle(target)).WorkingArea;
                int gap = auto ? Px(32) : 0;
                int width = Math.Min(target.Width, area.Width - 2 * gap), height = Math.Min(target.Height, area.Height - 2 * gap);
                int x = auto ? area.Right - width - gap : Math.Max(area.Left, Math.Min(area.Right - width, target.X));
                int y = auto ? area.Top + gap : Math.Max(area.Top, Math.Min(area.Bottom - height, target.Y));
                Bounds = new Rectangle(x, y, width, height);
            }
            if (old == null || old.meetingFontSize != next.meetingFontSize || old.meetingFontFamily != next.meetingFontFamily)
            {
                string family, secondary;
                FontStyle style;
                FontResolver.Resolve(next.meetingFontFamily, out family, out style, out secondary);
                var replacement = new Font(family, Px(next.meetingFontSize), FontStyle.Regular, GraphicsUnit.Pixel);
                Body.Dispose();
                Body = replacement;
            }
            if (old == null || old.meetingOpacity != next.meetingOpacity)
                Opacity = next.meetingOpacity / 100.0;
            var theme = next.Clone();
            theme.overlayTheme = next.meetingTheme;
            bool dark = theme.ResolveDark();
            if (old == null || _dark != dark) SetTheme(dark);
            if (_editor != null && !_editor.IsDisposed) _editor.Sync(_config, _dark);
            Invalidate();
        }

        protected override void SaveBounds()
        {
            var patch = new Dictionary<string, object> {
                { "meetingX", Left }, { "meetingY", Top },
                { "meetingWidth", (int)Math.Round(Width / ScaleFactor) },
                { "meetingHeight", (int)Math.Round(Height / ScaleFactor) }
            };
            ApplyStyle(patch, true);
        }

        private void ApplyStyle(Dictionary<string, object> patch, bool persist)
        {
            var next = _config.Clone();
            next.ApplyDict(patch);
            Configure(next);
            if (persist) IpcOut.SendPatch(patch);
        }

        private void ToggleStyle()
        {
            if (_editor != null && !_editor.IsDisposed) { _editor.Close(); return; }
            var editor = _editor = new MeetingAppearance(ScaleFactor, ApplyStyle);
            editor.Sync(_config, _dark);
            var area = Screen.FromControl(this).WorkingArea;
            int x = Left - editor.Width - Px(10);
            if (x < area.Left) x = Math.Min(area.Right - editor.Width, Right + Px(10));
            editor.Location = new Point(Math.Max(area.Left, x), Math.Max(area.Top, Math.Min(Top, area.Bottom - editor.Height)));
            editor.FormClosed += delegate { _editor = null; };
            editor.Show(this);
        }

        public void SetTheme(bool dark)
        {
            _dark = dark;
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

        protected override bool ActionAt(Point p)
        {
            return StyleButton.Contains(p) || EndButton.Contains(p) || AlternateButton.Contains(p);
        }

        protected override void ClickAt(Point p)
        {
            if (StyleButton.Contains(p)) ToggleStyle();
            else if (EndButton.Contains(p)) IpcOut.SendSimple("request_end_meeting");
            else if (AlternateButton.Contains(p))
                IpcOut.SendSimple(_returnToBar ? "request_meeting_to_background" : "request_meeting_to_captions");
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                IpcOut.SendSimple("request_meeting_to_background");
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
                for (int n = 5; n < 16; n += 4)
                    g.DrawLine(pen, Width - Px(n), Height - Px(4), Width - Px(4), Height - Px(n));
            }
            using (var brush = new SolidBrush(_red)) g.FillEllipse(brush, x, Px(18), Px(8), Px(8));
            var elapsed = TimeSpan.FromMilliseconds(_started > 0 ?
                Math.Max(0, (DateTime.UtcNow.Ticks - 621355968000000000L) / 10000 - _started) : 0);
            LabelText(g, _title, Heading, _ink, new Rectangle(Px(34), 0, Width - Px(235), Px(44)));
            LabelText(g, elapsed.ToString(@"hh\:mm\:ss"), Small, _muted, new Rectangle(Width - Px(193), 0, Px(66), Px(44)));
            LabelText(g, "外观", Small, _accent, StyleButton);
            LabelText(g, _returnToBar ? "结束并返回" : "结束记录", Small, _red, EndButton);
            LabelText(g, _returnToBar ? "结束并收起" : "结束并转字幕", Small, _accent, AlternateButton);
            LabelText(g, _badge ?? "", Small, _muted, new Rectangle(x, bottom, Width - Px(125), Height - bottom));
            int y = Px(54);
            if (_items.Count == 0)
                LabelText(g, String.IsNullOrEmpty(_hint) ? "等待会议发言…" : _hint, Body, _muted, new Rectangle(x, y, w, bottom - y), true);

            // Latest utterance stays at a fixed reading position, older lines fill the remaining space.
            for (int i = _items.Count - 1; i >= 0 && bottom - y >= Body.Height + Px(28); i--)
            {
                var row = _items[i];
                bool latest = i == _items.Count - 1;
                string name = String.IsNullOrEmpty(row.speaker) ? (row.isLive ? "正在听写" : "发言") : row.speaker;
                if (row.pending) name += "  ·  翻译中";
                if (!String.IsNullOrEmpty(row.error)) name += "  ·  翻译失败";
                LabelText(g, name, Small, _muted, new Rectangle(x, y, w, Px(20)));
                y += Px(23);
                string src = row.sourceText, tr = row.translatedText;
                string mode = _config.meetingDisplayMode;
                if (mode == "source-only") tr = "";
                if (mode == "translation-only" && !String.IsNullOrEmpty(tr)) src = "";
                bool translatedFirst = mode == "bilingual-trans-first";
                var lines = translatedFirst ? new [] { tr, src } : new [] { src, tr };
                for (int j = 0; j < lines.Length; j++)
                {
                    string s = lines[j];
                    if (String.IsNullOrEmpty(s) || bottom - y < Body.Height) continue;
                    int available = bottom - y - Px(3);
                    if (j == 0 && !String.IsNullOrEmpty(lines[1]) && available >= Body.Height * 2 + Px(4))
                        available -= Body.Height + Px(4);
                    int height = TextRenderer.MeasureText(g, s, Body, new Size(w, Int32.MaxValue),
                        TextFormatFlags.NoPadding | TextFormatFlags.WordBreak | TextFormatFlags.NoPrefix).Height;
                    int limit = latest ? Math.Max(1, available / Body.Height) : 1;
                    height = Math.Min(Math.Min(height, Body.Height * limit), available);
                    LabelText(g, s, Body, !latest ? _muted : (s == row.sourceText ? _ink : _accent),
                        new Rectangle(x, y, w, height), true);
                    y += height + Px(4);
                }
                y += Px(9);
            }
        }
        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                _clock.Dispose();
                if (_editor != null && !_editor.IsDisposed) _editor.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
