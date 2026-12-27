// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;
import "forge-std/Test.sol";
import "../src/BurnrateGuard.sol";

interface ITransactionGuard {
    function checkTransaction(address to, uint256 value, bytes memory data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice,
        address gasToken, address payable refundReceiver, bytes memory signatures, address msgSender) external;
    function checkAfterExecution(bytes32 hash, bool success) external;
}

contract BurnrateGuardTest is Test {
    BurnrateGuard g;
    address SAFE = address(this);
    address OWNER = address(0xB055);
    address SHOP = address(0x5409);
    address EVIL = address(0xE11);
    address TOKEN = address(0x70C3);
    address ROUTER = address(0x7007);

    function setUp() public {
        g = new BurnrateGuard(SAFE, OWNER);
        vm.startPrank(OWNER);
        g.setTarget(TOKEN, true); g.setTarget(ROUTER, true); g.setPayee(SHOP, true); g.setSpender(ROUTER, true);
        g.setLimit(g.NATIVE(), 1 ether, 0); g.setLimit(TOKEN, 1000e6, 5000e6);
        vm.stopPrank();
        vm.warp(1_800_000_000);
    }
    function check(address to, uint256 value, bytes memory data) internal { g.checkTransaction(to, value, data, BurnrateGuard.Operation.Call, 0, 0, 0, address(0), payable(address(0)), "", address(0)); }
    function transfer(address to, uint256 n) internal pure returns (bytes memory) { return abi.encodeWithSelector(0xa9059cbb, to, n); }

    function test_reportsTheGuardInterface() public view {
        assertTrue(g.supportsInterface(type(ITransactionGuard).interfaceId));
        assertTrue(g.supportsInterface(0x01ffc9a7));
        assertFalse(g.supportsInterface(0xffffffff));
    }
    function test_onlyTheSafe() public { vm.prank(EVIL); vm.expectRevert(BurnrateGuard.NotSafe.selector); check(SHOP, 1, ""); }
    function test_ethToThePayeeWithinTheDailyLimit() public { check(SHOP, 0.6 ether, ""); check(SHOP, 0.4 ether, ""); assertEq(g.spentToday(address(0)), 1 ether); }
    function test_ethOverTheDailyLimit() public { check(SHOP, 0.6 ether, ""); vm.expectRevert(abi.encodeWithSelector(BurnrateGuard.OverDailyLimit.selector, address(0), 0.5 ether, 0.4 ether)); check(SHOP, 0.5 ether, ""); }
    function test_theLimitResetsTheNextDay() public { check(SHOP, 1 ether, ""); vm.warp(block.timestamp + 1 days); check(SHOP, 1 ether, ""); }
    function test_ethToAStranger() public { vm.expectRevert(abi.encodeWithSelector(BurnrateGuard.NotPayee.selector, EVIL)); check(EVIL, 1, ""); }
    function test_tokenToThePayee() public { check(TOKEN, 0, transfer(SHOP, 1000e6)); }
    function test_tokenToAStranger() public { vm.expectRevert(abi.encodeWithSelector(BurnrateGuard.NotPayee.selector, EVIL)); check(TOKEN, 0, transfer(EVIL, 1)); }
    function test_tokenOverTheLimit() public { vm.expectRevert(); check(TOKEN, 0, transfer(SHOP, 1000e6 + 1)); }
    function test_tokenSplitOverTheDayIsCaught() public { check(TOKEN, 0, transfer(SHOP, 600e6)); vm.expectRevert(); check(TOKEN, 0, transfer(SHOP, 600e6)); }
    function test_aTokenWithNoLimitCannotBePaidOut() public { vm.prank(OWNER); g.setTarget(address(0x7777), true); vm.expectRevert(); check(address(0x7777), 0, transfer(SHOP, 1)); }
    function test_transferFromTheSafeToAStranger() public { vm.expectRevert(abi.encodeWithSelector(BurnrateGuard.NotPayee.selector, EVIL)); check(TOKEN, 0, abi.encodeWithSelector(0x23b872dd, SAFE, EVIL, 1)); }
    function test_transferFromTheSafeCountsAgainstTheLimit() public { check(TOKEN, 0, abi.encodeWithSelector(0x23b872dd, SAFE, SHOP, 1000e6)); vm.expectRevert(); check(TOKEN, 0, transfer(SHOP, 1)); }
    function test_callToAnUnlistedContract() public { vm.expectRevert(abi.encodeWithSelector(BurnrateGuard.NotTarget.selector, EVIL)); check(EVIL, 0, hex"12345678"); }
    function test_delegatecall() public { vm.expectRevert(BurnrateGuard.DelegateCall.selector); g.checkTransaction(ROUTER, 0, hex"12345678", BurnrateGuard.Operation.DelegateCall, 0, 0, 0, address(0), payable(address(0)), "", address(0)); }
    function test_gasRefund() public { vm.expectRevert(BurnrateGuard.Refund.selector); g.checkTransaction(SHOP, 1, "", BurnrateGuard.Operation.Call, 0, 0, 1, address(0), payable(EVIL), "", address(0)); }
    function test_approveToAListedSpenderUnderTheCap() public { check(TOKEN, 0, abi.encodeWithSelector(0x095ea7b3, ROUTER, 5000e6)); }
    function test_approveOverTheCap() public { vm.expectRevert(abi.encodeWithSelector(BurnrateGuard.OverApproveCap.selector, TOKEN, type(uint256).max)); check(TOKEN, 0, abi.encodeWithSelector(0x095ea7b3, ROUTER, type(uint256).max)); }
    function test_approveToAStranger() public { vm.expectRevert(abi.encodeWithSelector(BurnrateGuard.NotSpender.selector, EVIL)); check(TOKEN, 0, abi.encodeWithSelector(0x095ea7b3, EVIL, 1)); }
    function test_revokeFromAnyone() public { check(TOKEN, 0, abi.encodeWithSelector(0x095ea7b3, EVIL, 0)); }
    function test_increaseAllowanceRefused() public { vm.expectRevert(BurnrateGuard.UseApprove.selector); check(TOKEN, 0, abi.encodeWithSelector(0x39509351, ROUTER, 1)); }
    function test_extraCalldataRefused() public { vm.expectRevert(BurnrateGuard.Malformed.selector); check(TOKEN, 0, abi.encodePacked(transfer(SHOP, 1), uint256(7))); }
    function test_dirtyAddressRefused() public { vm.expectRevert(); check(TOKEN, 0, abi.encodePacked(bytes4(0xa9059cbb), uint256(uint160(SHOP)) | (uint256(1) << 200), uint256(1))); }
    function test_ethWithACallToARouterIsAPaymentToIt() public { vm.expectRevert(abi.encodeWithSelector(BurnrateGuard.NotPayee.selector, ROUTER)); check(ROUTER, 1, hex"12345678"); }
    function test_aRouterCallWithoutValue() public { check(ROUTER, 0, hex"12345678"); }
    function test_selfCallNeedsTheOwner() public {
        bytes memory removeGuard = abi.encodeWithSignature("setGuard(address)", address(0));
        vm.expectRevert(BurnrateGuard.SelfCall.selector); check(SAFE, 0, removeGuard);
        vm.prank(EVIL); vm.expectRevert(BurnrateGuard.NotOwner.selector); g.clearSelfCall(keccak256(removeGuard));
        vm.prank(OWNER); g.clearSelfCall(keccak256(removeGuard));
        check(SAFE, 0, removeGuard);
        vm.expectRevert(BurnrateGuard.SelfCall.selector); check(SAFE, 0, removeGuard);   // once
    }
    function test_onlyTheOwnerChangesTheLists() public { vm.prank(EVIL); vm.expectRevert(BurnrateGuard.NotOwner.selector); g.setPayee(EVIL, true); }
    function testFuzz_neverMoreThanTheDailyLimit(uint96 a, uint96 b) public {
        uint256 x = uint256(a) % 2 ether;
        uint256 y = uint256(b) % 2 ether;
        bool first = x <= 1 ether;
        if (!first) { vm.expectRevert(); check(SHOP, x, ""); return; }
        check(SHOP, x, "");
        if (x + y > 1 ether) vm.expectRevert();
        check(SHOP, y, "");
        assertLe(g.spentToday(address(0)), 1 ether);
    }
}
