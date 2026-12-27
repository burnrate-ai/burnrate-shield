// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title BurnrateGuard — limits a Safe enforces on chain, whatever signs for it.
/// @notice A Safe transaction guard (Safe 1.3/1.4 `setGuard`). It is the last layer of Burnrate Shield: the off-chain Shield reads
/// a transaction in full before an agent's key signs it; this guard checks, inside the Safe, the few things that must hold even
/// if everything off chain is broken: no delegatecall, calls only to listed contracts, ERC-20 and ETH payments only to listed
/// payees and within a daily amount per asset, allowances only to listed spenders and never above a cap, no gas refunds, and no
/// change to the Safe itself unless the guard's owner (the human, not the agent) cleared that exact call first.
/// @dev It reads the outer call only. A call to a listed router or contract runs with the Safe's authority, so list only
/// contracts that cannot be made to move the Safe's funds elsewhere (a router that pays the caller, a token), and keep the
/// off-chain Shield in front for what is inside such calls.
contract BurnrateGuard {
    enum Operation { Call, DelegateCall }

    address public immutable safe;      // the one Safe this guard serves
    address public owner;               // may change the lists and limits; should be the human's key, not the agent's
    address public constant NATIVE = address(0);

    mapping(address => bool) public isTarget;   // contracts the Safe may call (tokens, routers)
    mapping(address => bool) public isPayee;    // may receive ETH and tokens
    mapping(address => bool) public isSpender;  // may be given an allowance
    mapping(address => uint256) public dailyLimit;   // per asset (NATIVE for ETH); 0 = that asset may not be paid out
    mapping(address => uint256) public approveCap;   // per token: the largest allowance
    mapping(address => uint256) public spentToday;   // per asset, in the current day
    mapping(address => uint64) public dayOf;         // per asset: the day spentToday belongs to
    mapping(bytes32 => bool) public selfCallCleared; // keccak256(data) of a call to the Safe itself the owner cleared, once

    error NotSafe(); error NotOwner(); error DelegateCall(); error NotTarget(address to); error NotPayee(address to);
    error NotSpender(address spender); error OverDailyLimit(address asset, uint256 wanted, uint256 left); error OverApproveCap(address token, uint256 amount);
    error Refund(); error SelfCall(); error Malformed(); error UseApprove();

    event Owner(address owner); event Listed(string list, address who, bool on); event Limit(address asset, uint256 daily, uint256 approveCap); event Cleared(bytes32 dataHash);

    constructor(address safe_, address owner_) { safe = safe_; owner = owner_; emit Owner(owner_); }
    modifier onlyOwner() { if (msg.sender != owner) revert NotOwner(); _; }

    function setOwner(address o) external onlyOwner { owner = o; emit Owner(o); }
    function setTarget(address a, bool on) external onlyOwner { isTarget[a] = on; emit Listed("target", a, on); }
    function setPayee(address a, bool on) external onlyOwner { isPayee[a] = on; emit Listed("payee", a, on); }
    function setSpender(address a, bool on) external onlyOwner { isSpender[a] = on; emit Listed("spender", a, on); }
    function setLimit(address asset, uint256 daily, uint256 cap) external onlyOwner { dailyLimit[asset] = daily; approveCap[asset] = cap; emit Limit(asset, daily, cap); }
    /// The owner clears one call to the Safe itself (an owner change, a module, removing this guard): it may run once.
    function clearSelfCall(bytes32 dataHash) external onlyOwner { selfCallCleared[dataHash] = true; emit Cleared(dataHash); }

    /// ERC-165: Safe 1.4 checks that a guard reports the guard interface.
    function supportsInterface(bytes4 id) external pure returns (bool) { return id == 0xe6d7a83a || id == 0x01ffc9a7; }

    function checkTransaction(address to, uint256 value, bytes memory data, Operation operation, uint256, uint256, uint256 gasPrice,
        address, address payable, bytes memory, address) external {
        if (msg.sender != safe) revert NotSafe();
        if (operation != Operation.Call) revert DelegateCall();
        if (gasPrice != 0) revert Refund();                       // a refund pays the relayer from the Safe
        if (to == safe) {                                          // the Safe's own settings: only what the owner cleared, once
            bytes32 h = keccak256(data);
            if (!selfCallCleared[h]) revert SelfCall();
            selfCallCleared[h] = false;
            if (value != 0) revert SelfCall();
            return;
        }
        if (data.length == 0) {                                    // plain ETH
            if (!isPayee[to]) revert NotPayee(to);
            _spend(NATIVE, value);
            return;
        }
        if (!isTarget[to]) revert NotTarget(to);
        if (value != 0) { if (!isPayee[to]) revert NotPayee(to); _spend(NATIVE, value); }   // ETH sent with a call is a payment to it
        bytes4 sel = bytes4(data);
        if (sel == 0xa9059cbb) {                                   // transfer(address,uint256)
            (address r, uint256 n) = _two(data);
            if (!isPayee[r]) revert NotPayee(r);
            _spend(to, n);
        } else if (sel == 0x23b872dd) {                            // transferFrom(address,address,uint256)
            if (data.length != 100) revert Malformed();
            (address f, address r, uint256 n) = abi.decode(_args(data), (address, address, uint256));
            if (f == safe) { if (!isPayee[r]) revert NotPayee(r); _spend(to, n); }
        } else if (sel == 0x39509351) {                            // increaseAllowance: repeated, it would pass any cap
            revert UseApprove();
        } else if (sel == 0x095ea7b3) {                            // approve(address,uint256)
            (address s, uint256 n) = _two(data);
            if (n != 0) { if (!isSpender[s]) revert NotSpender(s); if (n > approveCap[to]) revert OverApproveCap(to, n); }
        }
        // any other call goes only to a listed target (rule above); what it does inside is the off-chain Shield's to judge
    }

    function checkAfterExecution(bytes32, bool) external view { if (msg.sender != safe) revert NotSafe(); }

    function _spend(address asset, uint256 n) internal {
        if (n == 0) return;
        uint64 today = uint64(block.timestamp / 1 days);
        if (dayOf[asset] != today) { dayOf[asset] = today; spentToday[asset] = 0; }
        uint256 left = dailyLimit[asset] - (spentToday[asset] > dailyLimit[asset] ? dailyLimit[asset] : spentToday[asset]);
        if (n > left) revert OverDailyLimit(asset, n, left);
        spentToday[asset] += n;
    }
    function _args(bytes memory data) internal pure returns (bytes memory a) {
        a = new bytes(data.length - 4);
        for (uint256 i = 0; i < a.length; i++) a[i] = data[i + 4];
    }
    /// (address, uint256) with exactly those two words: a longer or shorter calldata is refused, so it cannot hide a second meaning
    function _two(bytes memory data) internal pure returns (address, uint256) {
        if (data.length != 68) revert Malformed();
        return abi.decode(_args(data), (address, uint256));
    }
}
