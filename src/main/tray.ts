import { Tray, Menu, nativeImage, app } from 'electron';
import * as path from 'path';

function loadTrayIcon(active: boolean): Electron.NativeImage {
  const icon = active ? 'tray-active.png' : 'app-icon.png';
  return nativeImage.createFromPath(path.join(__dirname, '..', 'renderer', icon)).resize({ width: 16, height: 16 });
}

export class TrayManager {
  private tray: Tray | null = null;
  private readonly idleIcon = loadTrayIcon(false);
  private readonly activeIcon = loadTrayIcon(true);

  constructor(
    private onShowWindow: () => void,
    private onQuitApp: () => void,
    private getStatusInfo: () => { port: number; activeCount: number; autoStart: boolean },
    private onToggleAutoStart: (enabled: boolean) => void
  ) {}

  public init(): void {
    try {
      this.tray = new Tray(this.idleIcon);
      this.tray.setToolTip('FalconDesk Remote Desktop');
      this.tray.on('click', () => this.onShowWindow());
      this.tray.on('double-click', () => this.onShowWindow());
      this.refreshMenu();
    } catch (err) {
      console.warn('[TrayManager] Could not initialize system tray:', err);
    }
  }

  public refreshMenu(): void {
    if (!this.tray) return;
    const status = this.getStatusInfo();
    this.tray.setImage(status.activeCount > 0 ? this.activeIcon : this.idleIcon);

    const statusLabel =
      status.activeCount > 0
        ? `🟢 Đang có ${status.activeCount} thiết bị điều khiển (Port ${status.port})`
        : `⚡ Sẵn sàng kết nối (Port ${status.port})`;

    const menu = Menu.buildFromTemplate([
      {
        label: 'FalconDesk Remote Desktop',
        enabled: false,
      },
      {
        label: statusLabel,
        enabled: false,
      },
      { type: 'separator' },
      {
        label: 'Mở bảng điều khiển',
        click: () => this.onShowWindow(),
      },
      {
        label: 'Khởi động cùng Windows / macOS',
        type: 'checkbox',
        checked: status.autoStart,
        click: (item) => this.onToggleAutoStart(item.checked),
      },
      { type: 'separator' },
      {
        label: 'Thoát hoàn toàn',
        click: () => {
          this.onQuitApp();
          app.quit();
        },
      },
    ]);

    this.tray.setContextMenu(menu);
  }
}
