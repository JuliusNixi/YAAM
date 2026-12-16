"""Keep Windows snippet descendants in a job until the client releases the run."""
from contextlib import contextmanager
import ctypes
from ctypes import wintypes
import subprocess


class BasicLimits(ctypes.Structure):
    _fields_ = [("ProcessTime", ctypes.c_longlong), ("JobTime", ctypes.c_longlong),
                ("LimitFlags", wintypes.DWORD), ("MinimumWorkingSet", ctypes.c_size_t),
                ("MaximumWorkingSet", ctypes.c_size_t), ("ActiveProcessLimit", wintypes.DWORD),
                ("Affinity", ctypes.c_size_t), ("PriorityClass", wintypes.DWORD),
                ("SchedulingClass", wintypes.DWORD)]


class ExtendedLimits(ctypes.Structure):
    _fields_ = [("Basic", BasicLimits), ("IoCounters", ctypes.c_ulonglong * 6),
                ("MemoryLimitsAndPeaks", ctypes.c_size_t * 4)]


@contextmanager
def launch(args, options):
    import psutil

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    def function(name, result, *types):
        f = getattr(kernel, name)
        f.argtypes, f.restype = types, result
        return f
    create = function("CreateJobObjectW", wintypes.HANDLE, wintypes.LPVOID, wintypes.LPCWSTR)
    configure = function("SetInformationJobObject", wintypes.BOOL, wintypes.HANDLE, ctypes.c_int, wintypes.LPVOID, wintypes.DWORD)
    assign = function("AssignProcessToJobObject", wintypes.BOOL, wintypes.HANDLE, wintypes.HANDLE)
    end = function("TerminateJobObject", wintypes.BOOL, wintypes.HANDLE, wintypes.UINT)
    close = function("CloseHandle", wintypes.BOOL, wintypes.HANDLE)
    job = create(None, None)
    if not job:
        raise ctypes.WinError(ctypes.get_last_error())
    proc = None
    try:
        limits = ExtendedLimits()
        limits.Basic.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not configure(job, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
            raise ctypes.WinError(ctypes.get_last_error())
        proc = subprocess.Popen(args, **options, creationflags=subprocess.CREATE_NO_WINDOW | 0x4)  # CREATE_SUSPENDED
        if not assign(job, int(proc._handle)):
            raise ctypes.WinError(ctypes.get_last_error())
        psutil.Process(proc.pid).resume()
        def terminate():
            if not end(job, 1):
                raise ctypes.WinError(ctypes.get_last_error())
        yield proc, terminate
    finally:
        close(job)
        if proc is not None:
            if proc.poll() is None:
                proc.kill()
            proc.wait()
