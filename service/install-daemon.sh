#!/bin/bash
# Pi CoreAI — Kernel Agent Daemon Installer
#
# Usage: ./install-daemon.sh [install|uninstall|status]
#   install   - Install and start the systemd service
#   uninstall - Stop and remove the systemd service
#   status    - Check daemon status

set -e

PROJECT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
SERVICE_NAME="coreai"
SERVICE_FILE="$PROJECT_DIR/service/$SERVICE_NAME.service"
SERVICE_SCRIPT="$PROJECT_DIR/service/coreai.mjs"

# Resolve real user if running as root
if [ "$EUID" = "0" ]; then
  USER_NAME="$SUDO_USER"
  USER_HOME="$(eval echo ~$SUDO_USER)"
else
  USER_NAME="$USER"
  USER_HOME="$HOME"
fi

install_service() {
  echo "Installing Pi CoreAI Kernel Agent daemon..."
  
  # Check dependencies
  if ! command -v node &>/dev/null; then
    echo "Error: node is not installed"
    exit 1
  fi
  
  if ! command -v systemctl &>/dev/null; then
    echo "Warning: systemctl not found. Installing script only."
    install_script_only
    exit 0
  fi
  
  # Install systemd service (user-level)
  mkdir -p "$USER_HOME/.config/systemd/user"
  cp "$SERVICE_FILE" "$USER_HOME/.config/systemd/user/$SERVICE_NAME.service"
  
  # Replace %h placeholder with actual home directory
  sed -i "s|%h|$USER_HOME|g" "$USER_HOME/.config/systemd/user/$SERVICE_NAME.service"
  
  # Enable and start
  systemctl --user daemon-reload
  systemctl --user enable "$SERVICE_NAME"
  systemctl --user start "$SERVICE_NAME"
  
  echo "✅ Daemon installed and started!"
  echo "   Check status: systemctl --user status $SERVICE_NAME"
  echo "   Stop:        systemctl --user stop $SERVICE_NAME"
  echo "   View logs:    journalctl --user -u $SERVICE_NAME -f"
}

install_script_only() {
  echo "Creating start/stop scripts..."
  
  # Create a simple init script
  cat > "$USER_HOME/.local/bin/pi-coreai-daemon" << SCRIPT
#!/bin/bash
# Pi CoreAI Daemon controller
cd "$PROJECT_DIR"
case "\$1" in
  start)   node service/coreai.mjs start ;;
  stop)    node service/coreai.mjs stop  ;;
  status)  node service/coreai.mjs status ;;
  log)     node service/coreai.mjs log \$2 ;;
  *)       echo "Usage: pi-coreai-daemon {start|stop|status|log}" ;;
esac
SCRIPT
  chmod +x "$USER_HOME/.local/bin/pi-coreai-daemon"
  echo "✅ Script installed at ~/.local/bin/pi-coreai-daemon"
  echo "   Usage: pi-coreai-daemon {start|stop|status|log}"
  
  # Start the daemon
  node "$SERVICE_SCRIPT" start
  echo "   Daemon started."
}

uninstall_service() {
  echo "Removing Pi CoreAI Kernel Agent daemon..."
  
  # Stop the daemon directly
  node "$SERVICE_SCRIPT" stop 2>/dev/null || true
  
  # Remove systemd service if exists
  if [ -f "$USER_HOME/.config/systemd/user/$SERVICE_NAME.service" ]; then
    systemctl --user stop "$SERVICE_NAME" 2>/dev/null || true
    systemctl --user disable "$SERVICE_NAME" 2>/dev/null || true
    rm -f "$USER_HOME/.config/systemd/user/$SERVICE_NAME.service"
    systemctl --user daemon-reload
  fi
  
  # Remove script
  rm -f "$USER_HOME/.local/bin/pi-coreai-daemon"
  
  echo "✅ Daemon removed."
}

case "${1:-install}" in
  install)   install_service ;;
  uninstall) uninstall_service ;;
  status)
    if [ -f "$USER_HOME/.config/systemd/user/$SERVICE_NAME.service" ]; then
      systemctl --user status "$SERVICE_NAME" 2>/dev/null || true
    else
      node "$SERVICE_SCRIPT" status
    fi
    ;;
  *)
    echo "Usage: $0 {install|uninstall|status}"
    exit 1
    ;;
esac
