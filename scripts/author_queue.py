"""Cross-process, automatically released lock for an author queue/ack transaction."""
import contextlib,pathlib

class QueueBusy(RuntimeError):
    pass

@contextlib.contextmanager
def locked(path):
    lock=pathlib.Path(str(path)+'.lock');lock.parent.mkdir(parents=True,exist_ok=True)
    with lock.open('a+b') as handle:
        handle.seek(0,2)
        if handle.tell()==0:handle.write(b'\0');handle.flush()
        handle.seek(0)
        try:
            try:
                import msvcrt
            except ImportError:
                msvcrt=None
            if msvcrt:msvcrt.locking(handle.fileno(),msvcrt.LK_NBLCK,1)
            else:
                import fcntl
                fcntl.flock(handle.fileno(),fcntl.LOCK_EX|fcntl.LOCK_NB)
        except OSError as error:
            raise QueueBusy('Author queue is busy; retry without replacing its contents.') from error
        try:yield
        finally:
            handle.seek(0)
            if msvcrt:msvcrt.locking(handle.fileno(),msvcrt.LK_UNLCK,1)
            else:fcntl.flock(handle.fileno(),fcntl.LOCK_UN)
