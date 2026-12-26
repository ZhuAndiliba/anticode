//! Cross-platform process-tree lifecycle helpers.
//!
//! On Windows, child processes (language server, WSL bridge, Chrome for Testing)
//! are assigned to an anonymous Job Object with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`
//! so that if AntiCode exits or crashes, the OS kernel tears down the entire
//! child process tree without leaving orphan processes behind.

#[cfg(windows)]
pub(crate) mod windows_job {
    use std::{ffi::c_void, sync::OnceLock};

    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: u32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;

    #[repr(C)]
    struct JobObjectBasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    struct JobObjectExtendedLimitInformation {
        basic_limit_information: JobObjectBasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[cfg(target_pointer_width = "64")]
    const _: () = assert!(std::mem::size_of::<JobObjectExtendedLimitInformation>() == 144);
    #[cfg(target_pointer_width = "32")]
    const _: () = assert!(std::mem::size_of::<JobObjectExtendedLimitInformation>() == 112);

    unsafe extern "system" {
        fn CreateJobObjectW(lp_job_attributes: *mut c_void, lp_name: *const u16) -> *mut c_void;
        fn SetInformationJobObject(
            h_job: *mut c_void,
            job_object_information_class: u32,
            lp_job_object_information: *const c_void,
            cb_job_object_information_length: u32,
        ) -> i32;
        fn AssignProcessToJobObject(h_job: *mut c_void, h_process: *mut c_void) -> i32;
        fn CloseHandle(h_object: *mut c_void) -> i32;
    }

    static JOB_HANDLE: OnceLock<usize> = OnceLock::new();

    fn job_handle() -> *mut c_void {
        *JOB_HANDLE.get_or_init(|| unsafe {
            let handle = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
            if handle.is_null() {
                crate::logging::error("CreateJobObjectW returned null");
                return 0;
            }
            let mut info: JobObjectExtendedLimitInformation = std::mem::zeroed();
            info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = SetInformationJobObject(
                handle,
                JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                (&info as *const JobObjectExtendedLimitInformation).cast::<c_void>(),
                std::mem::size_of::<JobObjectExtendedLimitInformation>() as u32,
            );
            if ok == 0 {
                crate::logging::error("SetInformationJobObject(KILL_ON_JOB_CLOSE) failed");
                let _ = CloseHandle(handle);
                return 0;
            }
            handle as usize
        }) as *mut c_void
    }

    pub(crate) fn assign_child(child: &tokio::process::Child) {
        let job = job_handle();
        if job.is_null() {
            return;
        }
        let Some(raw) = child.raw_handle() else {
            return;
        };
        let ok = unsafe { AssignProcessToJobObject(job, raw as *mut c_void) };
        if ok == 0 {
            crate::logging::info(
                "AssignProcessToJobObject returned 0 (child remains managed via close/drop)",
            );
        }
    }
}

/// Assigns a spawned child process to the host's process-tree job object on Windows.
/// No-op on Unix platforms (where pipe EOF / process-group cleanup handles termination).
pub(crate) fn assign_child(_child: &tokio::process::Child) {
    #[cfg(windows)]
    windows_job::assign_child(_child);
}
