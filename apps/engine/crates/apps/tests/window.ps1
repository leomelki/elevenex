# A small app with windows, for the tests that need a real one. It says on its
# output what happens to it, and does not take the focus from whoever works here.
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'
using System; using System.Windows.Forms;
public class Quiet : Form {
  protected override bool ShowWithoutActivation { get { return true; } }
  public static void Say(string words) { Console.Out.WriteLine(words); Console.Out.Flush(); }
}
'@
$form = New-Object Quiet
$form.Text = 'Elevenex test'; $form.StartPosition = 'Manual'; $form.AutoScaleMode = 'None'
$form.Location = New-Object Drawing.Point 40, 40
$form.ClientSize = New-Object Drawing.Size 400, 300
$form.BackColor = [Drawing.Color]::FromArgb(200, 40, 40)
function Add($control, $x, $y) { $control.Location = New-Object Drawing.Point $x, $y; $form.Controls.Add($control) }
$text = New-Object Windows.Forms.TextBox; $text.Width = 200; Add $text 20 20
$text.Add_TextChanged({ [Quiet]::Say('text ' + $text.Text.Length) })
$text.Add_KeyDown({ [Quiet]::Say('key ' + $_.KeyData) })
$press = New-Object Windows.Forms.Button; $press.Text = 'Press'; Add $press 20 60
$press.Add_Click({ [Quiet]::Say('pressed') })
$grow = New-Object Windows.Forms.Button; $grow.Text = 'Grow'; Add $grow 120 60
$grow.Add_Click({ $form.ClientSize = New-Object Drawing.Size 500, 360; [Quiet]::Say('grown') })
$list = New-Object Windows.Forms.ComboBox; $list.DropDownStyle = 'DropDownList'; Add $list 20 100
[void]$list.Items.AddRange(@('one', 'two', 'three'))
$list.Add_SelectedIndexChanged({ [Quiet]::Say('chose ' + $list.Text) })
$form.Add_FormClosing({ [Quiet]::Say('closing') })
$form.Add_Shown({
  # One that outlives its parent, as development servers like to.
  $child = Start-Process ping.exe -ArgumentList '-n', '600', '127.0.0.1' -PassThru -WindowStyle Hidden
  [Quiet]::Say("up $PID $($child.Id)")
})
[Windows.Forms.Application]::Run($form)
exit 7
