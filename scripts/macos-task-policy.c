#include <dlfcn.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>
#include <sys/mman.h>
#include <mach/mach.h>
#include <mach/task_policy.h>
#include <mach-o/dyld.h>
#include <mach-o/getsect.h>

typedef kern_return_t (*task_policy_set_fn)(task_t, task_policy_flavor_t, task_policy_t, mach_msg_type_number_t);

static task_policy_set_fn real_task_policy_set;

/* Chromium logs an error when task_policy_set fails. On macOS 26 the Mach
 * port a sandboxed helper can send is only a task name port, and the kernel
 * rejects TASK_CATEGORY_POLICY and TASK_SUPPRESSION_POLICY on it with
 * KERN_INVALID_ARGUMENT. Retry through the control port from task_for_pid.
 */
static kern_return_t YAAM_task_policy_set(task_t task, task_policy_flavor_t flavor,
                                           task_policy_t policy_info, mach_msg_type_number_t count) {
  kern_return_t result = real_task_policy_set(task, flavor, policy_info, count);
  if (result != KERN_INVALID_ARGUMENT ||
      (flavor != TASK_CATEGORY_POLICY && flavor != TASK_SUPPRESSION_POLICY)) {
    return result;
  }
  int pid = -1;
  if (pid_for_task(task, &pid) != KERN_SUCCESS || pid <= 0) return KERN_SUCCESS;
  mach_port_t control = MACH_PORT_NULL;
  if (task_for_pid(mach_task_self(), pid, &control) != KERN_SUCCESS) return KERN_SUCCESS;
  result = real_task_policy_set(control, flavor, policy_info, count);
  mach_port_deallocate(mach_task_self(), control);
  return result == KERN_SUCCESS ? result : KERN_SUCCESS;
}

static void patch_got(const struct mach_header_64 *header) {
  if (!real_task_policy_set) return;
  const char *sections[][2] = {
    {"__DATA_CONST", "__got"},
    {"__DATA", "__got"},
  };
  long page = sysconf(_SC_PAGESIZE);
  for (size_t section = 0; section < 2; section++) {
    unsigned long size = 0;
    uint8_t *got = getsectiondata(header, sections[section][0], sections[section][1], &size);
    if (!got || size < sizeof(void *)) continue;
    void **slots = (void **)got;
    size_t count = size / sizeof(void *);
    for (size_t i = 0; i < count; i++) {
      if (slots[i] != (void *)real_task_policy_set) continue;
      uintptr_t addr = (uintptr_t)&slots[i];
      uintptr_t base = addr & ~(uintptr_t)(page - 1);
      if (mprotect((void *)base, (size_t)page, PROT_READ | PROT_WRITE) != 0) continue;
      slots[i] = (void *)YAAM_task_policy_set;
      mprotect((void *)base, (size_t)page, PROT_READ);
    }
  }
}

__attribute__((constructor))
static void YAAM_task_policy_init(void) {
  real_task_policy_set = (task_policy_set_fn)dlsym(RTLD_DEFAULT, "task_policy_set");
  if (!real_task_policy_set) return;
  uint32_t count = _dyld_image_count();
  for (uint32_t i = 0; i < count; i++) {
    const struct mach_header_64 *header = (const struct mach_header_64 *)_dyld_get_image_header(i);
    if (!header || header->magic != MH_MAGIC_64) continue;
    patch_got(header);
  }
}
