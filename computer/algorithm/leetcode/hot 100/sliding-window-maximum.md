---
url: >-
  https://blog.bytelighting.cn/ByteLighting/computer/algorithm/leetcode/hot
  100/sliding-window-maximum.md
---
# 滑动窗口最大值

[239.滑动窗口最大值](https://leetcode.cn/problems/sliding-window-maximum/description/?envType=study-plan-v2\&envId=top-100-liked)

## 题意

给你一个整数数组 `nums`，有一个大小为 k 的滑动窗口从数组的最左侧移动到数组的最右侧。你只可以看到在滑动窗口内的 k 个数字。滑动窗口每次只向右移动一位。

返回 滑动窗口中的最大值 。

## 思路一（优先队列）

使用优先队列，维护值和下标，窗口每次移动，判断当前最大值的位置，若已滑出窗口，则更新最大值，否则不更新。将每次移动的最大值保存在 `ans[]`中。

**代码：**

```cpp
class Solution {
public:
    vector<int> maxSlidingWindow(vector<int>& nums, int k) {
        int n = nums.size();
        priority_queue<pair<int, int>> q;
        for (int i = 0; i < k; i++){
            q.push({nums[i], i});
        }

        vector<int> ans = {q.top().first};
        for (int i = k; i < n; i++){
            q.push({nums[i], i});
            while (q.top().second <= i - k){
                q.pop();
            }
            ans.push_back(q.top().first);
        }

        return ans;
    }
};
```

## 思路二（单调队列）
