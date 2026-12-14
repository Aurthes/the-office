# Background work

Keep jobs recoverable; estimate shortest evidence-backed time left (D). Obey no-schedule rules; schedule only owned jobs. D<=5m: bounded waits. D>5m: 1 wakeup for same executor at now+D/2 (UTC ms), verify via `schedule_list`. On wakeup, re-estimate D: >5m updates same schedule ID to now+D/2; else disable wakeups & follow directly. Disable on done/fail; delete after turn. Overruns/wait timeouts/missed ETAs never justify restarting/killing healthy jobs. Follow-up!=approval; recurring schedules keep separate semantics.
