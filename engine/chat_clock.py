"""Wall-clock deadlines for scheduled chat entries across application clients."""
import heapq
import json
import math
import sys
import threading
import time

from engine.chat_composer import iso
from datetime import datetime


def milliseconds(value):
    if type(value) in (int,float) and math.isfinite(value):
        return value
    try:
        return datetime.fromisoformat(iso(value)).timestamp()*1000
    except (OSError, OverflowError, ValueError, TypeError):
        return None


def deadline(at, now=None, maxDelay=60000):
    target = milliseconds(at)
    current = time.time()*1000 if now is None else milliseconds(now)
    if target is None or current is None or type(maxDelay) not in (int,float) or not math.isfinite(maxDelay) or maxDelay <= 0:
        return {"valid": False}
    return dict(valid=True, due=target<=current, delay=min(maxDelay,max(0,target-current)))


class Clock:
    def __init__(self, emit):
        self.emit = emit
        self.condition = threading.Condition()
        self.entries = {}
        self.heap = []
        self.sequence = 0
        self.closed = False

    def change(self, command, id=None, at=None):
        with self.condition:
            if command == "clear":
                self.entries.clear()
                self.heap.clear()
            elif command in ("arm","disarm") and isinstance(id,str) and 0 < len(id) <= 256:
                self.entries.pop(id, None)
                stamp = milliseconds(at)
                if command == "arm" and stamp is not None:
                    self.sequence += 1
                    item = (stamp,self.sequence,id)
                    self.entries[id] = item
                    heapq.heappush(self.heap,item)
                if len(self.heap) > 2*len(self.entries)+64:
                    self.heap = list(self.entries.values())
                    heapq.heapify(self.heap)
            else:
                raise ValueError("Invalid request.")
            self.condition.notify()

    def run(self):
        with self.condition:
            while not self.closed:
                if not self.heap:
                    self.condition.wait()
                    continue
                first = self.heap[0]
                stamp, _, id = first
                if self.entries.get(id) != first:
                    heapq.heappop(self.heap)
                    continue
                plan = deadline(stamp)
                if plan["due"]:
                    heapq.heappop(self.heap)
                    del self.entries[id]
                    self.emit({"id": id})
                else:
                    self.condition.wait(plan["delay"]/1000)

    def close(self):
        with self.condition:
            self.closed = True
            self.condition.notify()


def main():
    def emit(value):
        print(json.dumps(value,separators=(",",":")),flush=True)
    clock = Clock(emit)
    thread = threading.Thread(target=clock.run,daemon=True)
    thread.start()
    try:
        for line in sys.stdin:
            try:
                clock.change(**json.loads(line))
            except (ValueError,TypeError,OverflowError):
                emit({"error":"Invalid request."})
    finally:
        clock.close()
        thread.join()


if __name__ == "__main__":
    main()
