# Starts the YouTube Cast receiver (resources/receiver) with the bundled
# Node.js runtime, forwards its log to kodi.log, restarts it if it stops and
# when the settings change, and stops it when Kodi exits.

import json
import os
import platform
import stat
import subprocess
import threading

import xbmc
import xbmcaddon
import xbmcvfs

ADDON_ID = 'service.youtube.cast'
ARCHES = {'x86_64': 'x64', 'amd64': 'x64', 'aarch64': 'arm64', 'arm64': 'arm64'}
LOG_LEVELS = {'ERROR': xbmc.LOGERROR, 'WARN': xbmc.LOGWARNING, 'INFO': xbmc.LOGINFO, 'DEBUG': xbmc.LOGDEBUG}


def log(message, level=xbmc.LOGINFO):
    xbmc.log('[{}] {}'.format(ADDON_ID, message), level)


def notify(addon, string_id):
    xbmc.executebuiltin('Notification({},{},6000,{})'.format(
        addon.getAddonInfo('name'), addon.getLocalizedString(string_id).replace(',', ''),
        addon.getAddonInfo('icon')))


class Service(xbmc.Monitor):
    def __init__(self):
        super().__init__()
        self.process = None
        self.settings = None
        self.failures = 0

    # --- settings ------------------------------------------------------------

    def read_settings(self):
        addon = xbmcaddon.Addon(ADDON_ID)
        name = addon.getSettingString('device_name').strip()
        if not name:
            name = xbmc.getInfoLabel('System.FriendlyName') or 'Kodi'
        return addon, {
            'name': name,
            'dial_port': addon.getSettingInt('dial_port') or 8098,
            'kodi_port': addon.getSettingInt('kodi_port') or 9090,
            'volume': addon.getSettingBool('volume_control'),
            'notify': addon.getSettingBool('notifications'),
            'debug': addon.getSettingBool('debug'),
        }

    def onSettingsChanged(self):
        _, settings = self.read_settings()
        if settings != self.settings:
            log('Settings changed, restarting the receiver.')
            self.stop()
            self.failures = 0

    # --- receiver process ----------------------------------------------------

    def start(self):
        addon, settings = self.read_settings()
        self.settings = settings
        root = xbmcvfs.translatePath(addon.getAddonInfo('path'))
        profile = xbmcvfs.translatePath(addon.getAddonInfo('profile'))
        node = os.path.join(root, 'resources', 'bin', 'node')
        script = os.path.join(root, 'resources', 'receiver', 'lib', 'receiver.mjs')

        machine = platform.machine().lower()
        if not os.path.isfile(node):
            log('Node.js runtime is missing ({}); install the zip built for this device ({}).'.format(
                node, ARCHES.get(machine, machine)), xbmc.LOGERROR)
            notify(addon, 32050)
            return False

        mode = os.stat(node).st_mode
        if not mode & stat.S_IXUSR:
            os.chmod(node, mode | stat.S_IXUSR | stat.S_IXGRP | stat.S_IXOTH)

        os.makedirs(profile, exist_ok=True)
        strings = {'connected': addon.getLocalizedString(32040)}
        env = dict(os.environ)
        env.update({
            'YTC_NAME': settings['name'],
            'YTC_DIAL_PORT': str(settings['dial_port']),
            'YTC_KODI_PORT': str(settings['kodi_port']),
            'YTC_DATA_DIR': profile,
            'YTC_VOLUME': '1' if settings['volume'] else '0',
            'YTC_NOTIFY': '1' if settings['notify'] else '0',
            'YTC_LOG_LEVEL': 'debug' if settings['debug'] else 'info',
            'YTC_PARENT_PID': str(os.getpid()),
            'YTC_STRINGS': json.dumps(strings),
        })
        try:
            self.process = subprocess.Popen(
                [node, '--no-deprecation', script],
                cwd=profile, env=env,
                stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                universal_newlines=True, encoding='utf-8', errors='replace', bufsize=1)
        except OSError as err:
            log('Could not start Node.js: {}'.format(err), xbmc.LOGERROR)
            notify(addon, 32051)
            return False
        threading.Thread(target=self.forward_log, args=(self.process,), daemon=True).start()
        log('Receiver started (pid {}), name "{}".'.format(self.process.pid, settings['name']))
        return True

    def forward_log(self, process):
        for line in process.stdout:
            line = line.rstrip()
            if not line:
                continue
            level, _, text = line.partition(' ')
            if level == 'DEBUG':
                # The receiver only prints these when "Debug logging" is on. Log
                # them at info level, or Kodi drops them unless its own debug
                # logging is enabled too.
                log('(debug) ' + text, xbmc.LOGINFO)
            elif level in LOG_LEVELS:
                log(text, LOG_LEVELS[level])
            else:
                log(line, xbmc.LOGINFO)

    def stop(self):
        process, self.process = self.process, None
        if process is None or process.poll() is not None:
            return
        process.terminate()
        try:
            process.wait(5)
        except subprocess.TimeoutExpired:
            process.kill()

    # --- main loop -----------------------------------------------------------

    def run(self):
        wait = 0
        while not self.abortRequested():
            if self.process is None or self.process.poll() is not None:
                if self.process is not None:
                    log('Receiver exited with code {}.'.format(self.process.returncode), xbmc.LOGWARNING)
                    self.process = None
                    self.failures += 1
                    wait = min(300, 5 * 2 ** min(self.failures, 6))
                if wait <= 0:
                    if not self.start():
                        self.failures += 1
                        wait = 600
                    else:
                        wait = 0
            if self.waitForAbort(1):
                break
            wait -= 1
            # A receiver that has been running for a while is healthy again.
            if self.process is not None and self.failures and wait < -600:
                self.failures = 0
        self.stop()
        log('Stopped.')


if __name__ == '__main__':
    Service().run()
