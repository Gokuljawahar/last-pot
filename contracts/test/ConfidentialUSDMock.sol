// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, ebool, euint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaBscConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984Minimal} from "../IERC7984Minimal.sol";

/// @notice LOCAL TESTS ONLY. Anyone can mint. On BNB testnet Last Pot uses Zama's cUSDCMock.
///         Mirrors the ERC-7984 behaviour that matters here: a transfer above the balance moves
///         an encrypted zero instead of reverting.
contract ConfidentialUSDMock is ZamaBscConfig, IERC7984Minimal {
    mapping(address => euint64) private _balance;
    mapping(address => mapping(address => uint48)) private _operator;

    function mint(address to, uint64 amount) external {
        _set(to, FHE.add(_balance[to], amount));
    }

    function confidentialBalanceOf(address a) external view returns (euint64) {
        return _balance[a];
    }

    function setOperator(address operator, uint48 until) external {
        _operator[msg.sender][operator] = until;
    }

    function isOperator(address holder, address spender) public view returns (bool) {
        return holder == spender || block.timestamp <= _operator[holder][spender];
    }

    function confidentialTransfer(address to, euint64 amount) external returns (euint64) {
        return _move(msg.sender, to, amount);
    }

    function confidentialTransferFrom(address from, address to, euint64 amount) external returns (euint64) {
        require(isOperator(from, msg.sender), "not operator");
        return _move(from, to, amount);
    }

    function _move(address from, address to, euint64 amount) private returns (euint64 moved) {
        require(FHE.isSenderAllowed(amount), "amount not allowed");
        require(FHE.isInitialized(_balance[from]), "zero balance");
        ebool enough = FHE.le(amount, _balance[from]);
        moved = FHE.select(enough, amount, FHE.asEuint64(0));
        _set(from, FHE.sub(_balance[from], moved));
        _set(to, FHE.add(_balance[to], moved));
        FHE.allow(moved, from);
        FHE.allow(moved, to);
        FHE.allowTransient(moved, msg.sender);
    }

    function _set(address a, euint64 v) private {
        _balance[a] = v;
        FHE.allowThis(v);
        FHE.allow(v, a);
    }
}
