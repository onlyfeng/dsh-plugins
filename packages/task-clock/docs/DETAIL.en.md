Enable **Persistent Mode and Task Clock** under Components below. Choose a compatible Astra or Astra Fast model. Use `/persistent` in an idle main conversation and repeat it to return to a fixed effort. You can also select **Persistent** directly. Compatible gateways offering only low and high are supported.

You can choose a provider, model and time limit per task here. The default deadline renews automatically. A fixed limit includes waits and downtime. Scheduling stops at the limit, but work in progress can finish later. Persistent tasks can incur multiple billable requests.

On compatible Responses gateways, the experimental stable prefix mode declares the effort change and available clock tools before the user input that starts the turn. Recovery, clock calls from earlier turns or changes to tool availability switch the rest of the turn to the standard protocol. [Usage, upgrades and removal](https://github.com/onlyfeng/dsh-plugins/tree/main/packages/task-clock#readme)
