# "Link with TV code": shows a code that the YouTube app on a phone accepts
# under Settings > Watch on TV > Enter TV code. Needed only for phones that do
# not see Kodi in the cast menu by themselves (for example on another network).

import json
import os
import urllib.request

import xbmcaddon
import xbmcgui
import xbmcvfs

ADDON = xbmcaddon.Addon('service.youtube.cast')
_ = ADDON.getLocalizedString


def control():
    profile = xbmcvfs.translatePath(ADDON.getAddonInfo('profile'))
    try:
        with open(os.path.join(profile, 'control.json'), encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def request(ctrl, path, timeout):
    url = 'http://127.0.0.1:{}{}?token={}'.format(ctrl['port'], path, ctrl['token'])
    with urllib.request.urlopen(url, timeout=timeout) as res:
        return json.loads(res.read().decode('utf-8'))


def main():
    name = ADDON.getAddonInfo('name')
    ctrl = control()
    if not ctrl:
        xbmcgui.Dialog().ok(name, _(32030))
        return
    progress = xbmcgui.DialogProgress()
    progress.create(name, _(32031))
    try:
        code = request(ctrl, '/pair', 25).get('code')
    except Exception:  # pylint: disable=broad-except
        code = None
    finally:
        progress.close()
    if not code:
        xbmcgui.Dialog().ok(name, _(32032))
        return
    pretty = ' '.join(code[i:i + 3] for i in range(0, len(code), 3))
    xbmcgui.Dialog().ok(name, _(32033).format(code='[B]{}[/B]'.format(pretty)))


if __name__ == '__main__':
    main()
