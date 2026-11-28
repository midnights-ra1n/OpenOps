"""OpenOps : vérifie un compte Linux par PAM. Entrée « utilisateur\\0mot de passe », sortie « ok » ou « refused ».

Lancé en root par openops-auth.socket (paquet), ou directement par le serveur en développement.
Seuls root et les membres de sudo, wheel ou admin peuvent se connecter. Bibliothèque standard seulement (ctypes).
"""
import ctypes
import ctypes.util
import grp
import os
import pwd
import sys
from ctypes import CFUNCTYPE, POINTER, Structure, byref, c_char_p, c_int, c_size_t, c_void_p, cast, sizeof

ADMIN_GROUPS = {'sudo', 'wheel', 'admin'}


class Message(Structure):
    _fields_ = [('msg_style', c_int), ('msg', c_char_p)]


class Response(Structure):
    _fields_ = [('resp', c_void_p), ('resp_retcode', c_int)]


CONV_FUNC = CFUNCTYPE(c_int, c_int, POINTER(POINTER(Message)), POINTER(POINTER(Response)), c_void_p)


class Conv(Structure):
    _fields_ = [('conv', CONV_FUNC), ('appdata_ptr', c_void_p)]


def is_admin(user):
    pw = pwd.getpwnam(user)
    if pw.pw_uid == 0:
        return True
    names = set()
    for gid in os.getgrouplist(user, pw.pw_gid):
        try:
            names.add(grp.getgrgid(gid).gr_name)
        except KeyError:
            pass
    return bool(names & ADMIN_GROUPS)


def pam_ok(user, password):
    libc = ctypes.CDLL(ctypes.util.find_library('c') or 'libc.so.6')
    libc.calloc.restype, libc.calloc.argtypes = c_void_p, [c_size_t, c_size_t]
    libc.strdup.restype, libc.strdup.argtypes = c_void_p, [c_char_p]
    pam = ctypes.CDLL(ctypes.util.find_library('pam') or 'libpam.so.0')
    pam.pam_start.argtypes = [c_char_p, c_char_p, POINTER(Conv), POINTER(c_void_p)]
    for f in (pam.pam_authenticate, pam.pam_acct_mgmt, pam.pam_end):
        f.argtypes = [c_void_p, c_int]

    def conv(n, msgs, resp, _):
        # PAM libère ces réponses lui-même : allocation par calloc/strdup obligatoire
        arr = cast(libc.calloc(n, sizeof(Response)), POINTER(Response))
        for i in range(n):
            style = msgs[i].contents.msg_style
            if style == 1:  # PAM_PROMPT_ECHO_OFF : mot de passe
                arr[i].resp = libc.strdup(password)
            elif style == 2:  # PAM_PROMPT_ECHO_ON : identifiant
                arr[i].resp = libc.strdup(user)
        resp[0] = arr
        return 0

    callback = CONV_FUNC(conv)
    handle = c_void_p()
    # /etc/pam.d/openops est posé par le paquet ; en développement, la pile « login » du système
    service = b'openops' if os.path.exists('/etc/pam.d/openops') else b'login'
    if pam.pam_start(service, user, byref(Conv(callback, None)), byref(handle)) != 0:
        return False
    rc = pam.pam_authenticate(handle, 0)
    if rc == 0:
        rc = pam.pam_acct_mgmt(handle, 0)
    pam.pam_end(handle, rc)
    return rc == 0


def main():
    data = sys.stdin.buffer.read(4096)
    user, _, password = data.partition(b'\0')
    try:
        ok = bool(user and password) and is_admin(user.decode()) and pam_ok(user, password)
    except Exception:  # compte inconnu, nom illisible, PAM absent : refus
        ok = False
    sys.stdout.write('ok\n' if ok else 'refused\n')
    sys.stdout.flush()


if __name__ == '__main__':
    main()
