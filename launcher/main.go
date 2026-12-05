//go:build windows && !iconpng

package main

import (
	"errors"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"

	"fyne.io/systray"
	"golang.org/x/sys/windows"
	"golang.org/x/sys/windows/registry"
)

const runKey = `Software\Microsoft\Windows\CurrentVersion\Run`

var (
	baseDir string
	appDir  string
	port    = "3210"

	mu      sync.Mutex
	proc    *exec.Cmd
	stdin   io.WriteCloser
	exited  chan struct{}
	opening bool
)

func main() {
	exe, _ := os.Executable()
	baseDir = filepath.Dir(exe)
	appDir = filepath.Join(baseDir, "app")
	port = readPort()

	name, _ := windows.UTF16PtrFromString(`Local\OfferLauncher`)
	if _, err := windows.CreateMutex(nil, false, name); errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
		openPanel()
		return
	}
	systray.Run(onReady, stopServer)
}

func onReady() {
	systray.SetIcon(iconOff)
	systray.SetTitle("Offer")
	systray.SetTooltip("Offer")

	mStatus := systray.AddMenuItem("Desligado", "")
	mStatus.Disable()
	systray.AddSeparator()
	mOpen := systray.AddMenuItem("Abrir painel", "")
	mToggle := systray.AddMenuItem("Desligar", "")
	mRestart := systray.AddMenuItem("Reiniciar", "")
	systray.AddSeparator()
	mLog := systray.AddMenuItem("Ver registro", "")
	mFolder := systray.AddMenuItem("Abrir pasta do Offer", "")
	mStartup := systray.AddMenuItemCheckbox("Iniciar com o Windows", "", startupEnabled())
	systray.AddSeparator()
	mQuit := systray.AddMenuItem("Sair", "Desliga o Offer e fecha este ícone")

	go startServer(true)

	go func() {
		last := ""
		for {
			on, owned := portUp(), running()
			state := "off"
			switch {
			case on:
				state = "on"
			case owned:
				state = "starting"
			}
			if state != last {
				last = state
				switch state {
				case "on":
					systray.SetIcon(iconOn)
					systray.SetTooltip("Offer: ligado")
					mStatus.SetTitle("Ligado")
					mToggle.SetTitle("Desligar")
				case "starting":
					systray.SetIcon(iconStarting)
					systray.SetTooltip("Offer: ligando")
					mStatus.SetTitle("Ligando…")
					mToggle.SetTitle("Desligar")
				default:
					systray.SetIcon(iconOff)
					systray.SetTooltip("Offer: desligado")
					mStatus.SetTitle("Desligado")
					mToggle.SetTitle("Ligar")
				}
			}
			time.Sleep(time.Second)
		}
	}()

	go func() {
		for {
			select {
			case <-mOpen.ClickedCh:
				if portUp() {
					openPanel()
				} else {
					go startServer(true)
				}
			case <-mToggle.ClickedCh:
				if running() || portUp() {
					go stopServer()
				} else {
					go startServer(true)
				}
			case <-mRestart.ClickedCh:
				go func() { stopServer(); startServer(false) }()
			case <-mLog.ClickedCh:
				shellOpen(logPath())
			case <-mFolder.ClickedCh:
				shellOpen(baseDir)
			case <-mStartup.ClickedCh:
				if setStartup(!mStartup.Checked()) == nil {
					if mStartup.Checked() {
						mStartup.Uncheck()
					} else {
						mStartup.Check()
					}
				}
			case <-mQuit.ClickedCh:
				systray.Quit()
				return
			}
		}
	}()
}

func startServer(openWhenReady bool) {
	mu.Lock()
	if proc != nil || opening {
		mu.Unlock()
		if openWhenReady {
			waitAndOpen()
		}
		return
	}
	if portUp() {
		mu.Unlock()
		if openWhenReady {
			openPanel()
		}
		return
	}
	opening = true
	defer func() { mu.Lock(); opening = false; mu.Unlock() }()

	_ = os.MkdirAll(filepath.Dir(logPath()), 0o755)
	logFile, err := os.OpenFile(logPath(), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o644)
	if err != nil {
		mu.Unlock()
		alert("Não foi possível criar o registro do Offer:\n" + err.Error())
		return
	}
	fmtLog(logFile, "Offer.exe: ligando")

	cmd := exec.Command(nodePath(), filepath.Join("src", "app.mjs"))
	cmd.Dir = appDir
	cmd.Env = append(os.Environ(), "OFFER_STOP_ON_STDIN_CLOSE=1")
	cmd.Stdout, cmd.Stderr = logFile, logFile
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true, CreationFlags: windows.CREATE_NO_WINDOW}
	in, _ := cmd.StdinPipe()
	if err := cmd.Start(); err != nil {
		logFile.Close()
		mu.Unlock()
		alert("Não foi possível ligar o Offer.\n\nNode.js não encontrado em:\n" + nodePath() + "\n\n" + err.Error())
		return
	}
	done := make(chan struct{})
	proc, stdin, exited = cmd, in, done
	mu.Unlock()

	go func() {
		_ = cmd.Wait()
		fmtLog(logFile, "Offer.exe: servidor encerrado")
		logFile.Close()
		mu.Lock()
		if proc == cmd {
			proc, stdin, exited = nil, nil, nil
		}
		mu.Unlock()
		close(done)
	}()

	for i := 0; i < 60; i++ {
		if portUp() {
			if openWhenReady {
				openPanel()
			}
			return
		}
		select {
		case <-done:
			alert("O Offer não conseguiu ligar. O registro será aberto para mostrar o motivo.")
			shellOpen(logPath())
			return
		case <-time.After(500 * time.Millisecond):
		}
	}
	alert("O Offer está demorando para ligar. Confira o registro em \"Ver registro\".")
}

// Fechar a entrada do processo pede ao Offer o encerramento normal (fila e sessão do WhatsApp gravadas).
func stopServer() {
	mu.Lock()
	cmd, in, done := proc, stdin, exited
	mu.Unlock()
	if cmd == nil {
		return
	}
	in.Close()
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		_ = cmd.Process.Kill()
		<-done
	}
}

func waitAndOpen() {
	for i := 0; i < 60; i++ {
		if portUp() {
			openPanel()
			return
		}
		time.Sleep(500 * time.Millisecond)
	}
}

func running() bool {
	mu.Lock()
	defer mu.Unlock()
	return proc != nil || opening
}

func portUp() bool {
	c, err := net.DialTimeout("tcp", "127.0.0.1:"+port, 300*time.Millisecond)
	if err != nil {
		return false
	}
	c.Close()
	return true
}

func nodePath() string {
	bundled := filepath.Join(appDir, "runtime", "node.exe")
	if _, err := os.Stat(bundled); err == nil {
		return bundled
	}
	if p, err := exec.LookPath("node.exe"); err == nil {
		return p
	}
	return bundled
}

func readPort() string {
	data, err := os.ReadFile(filepath.Join(appDir, ".env"))
	if err != nil {
		return "3210"
	}
	for _, line := range strings.Split(string(data), "\n") {
		k, v, ok := strings.Cut(strings.TrimSpace(line), "=")
		if ok && strings.EqualFold(strings.TrimSpace(k), "PORT") && strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return "3210"
}

func logPath() string { return filepath.Join(appDir, "logs", "offer.log") }

func fmtLog(w io.Writer, msg string) {
	_, _ = io.WriteString(w, "\r\n["+time.Now().Format("2006-01-02 15:04:05")+"] "+msg+"\r\n")
}

func openPanel() { shellOpen("http://127.0.0.1:" + port + "/") }

func shellOpen(target string) {
	verb, _ := windows.UTF16PtrFromString("open")
	t, _ := windows.UTF16PtrFromString(target)
	_ = windows.ShellExecute(0, verb, t, nil, nil, windows.SW_SHOWNORMAL)
}

func alert(msg string) {
	title, _ := windows.UTF16PtrFromString("Offer")
	text, _ := windows.UTF16PtrFromString(msg)
	windows.MessageBox(0, text, title, windows.MB_OK|windows.MB_ICONWARNING)
}

func startupEnabled() bool {
	k, err := registry.OpenKey(registry.CURRENT_USER, runKey, registry.QUERY_VALUE)
	if err != nil {
		return false
	}
	defer k.Close()
	_, _, err = k.GetStringValue("Offer")
	return err == nil
}

func setStartup(on bool) error {
	k, err := registry.OpenKey(registry.CURRENT_USER, runKey, registry.SET_VALUE)
	if err != nil {
		return err
	}
	defer k.Close()
	if !on {
		return k.DeleteValue("Offer")
	}
	exe, _ := os.Executable()
	return k.SetStringValue("Offer", `"`+exe+`"`)
}
